import { useState, useEffect, useRef } from 'react';
import { AnalysisIntent, EpisodeQueue } from './download-workflow';
import { pickBestFormat, type VideoInfo, type VideoFormat, type DownloadProgress, type AppSettings, type WebviewElement, type ExtractedData } from './shared/types';

const DEFAULT_SETTINGS: AppSettings = { downloadDirectory: '', autoDownloadHighestQuality: false };

function App() {
  const [url, setUrl] = useState('https://www.google.com');
  const [showDialog, setShowDialog] = useState(false);
  const [videoInfo, setVideoInfo] = useState<VideoInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [downloads, setDownloads] = useState<DownloadProgress[]>([]);
  const [showDownloadsMenu, setShowDownloadsMenu] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [selectedEpisodes, setSelectedEpisodes] = useState<Set<string>>(new Set());
  const webviewRef = useRef<WebviewElement | null>(null);

  // Inject path is constant for the app lifetime — compute once instead of
  // calling sendSync('get-inject-path-sync') on every render. App re-renders
  // on every download-progress tick, so a sendSync in the JSX would block the
  // renderer dozens of times per second during concurrent downloads.
  const [injectPath] = useState(() => window.electronAPI?.getInjectPath() || '');

  // Refs holding the latest values for the stable (mount-once) IPC listeners,
  // so the listeners don't need to re-subscribe when these change.
  const settingsRef = useRef(settings);
  useEffect(() => { settingsRef.current = settings; }, [settings]);
  const showDownloadsMenuRef = useRef(showDownloadsMenu);
  useEffect(() => { showDownloadsMenuRef.current = showDownloadsMenu; }, [showDownloadsMenu]);

  // Request token: each download-button click increments this; stale async
  // resolutions whose token no longer matches are discarded (race guard).
  const [intent] = useState(() => new AnalysisIntent());
  const [episodes] = useState(() => new EpisodeQueue());
  const writeEpisode = (row: DownloadProgress, previousId?: string) => setDownloads(prev =>
    prev.some(d => d.id === (previousId || row.id))
      ? prev.map(d => d.id === (previousId || row.id) ? row : d)
      : [row, ...prev]);

  // taskId -> {videoInfo, formatId} so an errored/cancelled download can retry.
  const downloadMetaRef = useRef<Map<string, { videoInfo: VideoInfo; formatId: string }>>(new Map());

  // Load settings on mount
  useEffect(() => {
    window.electronAPI?.getSettings().then((s: AppSettings) => setSettings({ ...DEFAULT_SETTINGS, ...s }));
  }, []);

  const saveSettings = (newSettings: AppSettings) => {
    setSettings(newSettings);
    window.electronAPI?.saveSettings(newSettings);
  };

  const closeDialog = () => { intent.cancel(); setShowDialog(false); };

  // Stable IPC listeners — subscribe once, never re-subscribe on panel toggle.
  // (Previously this effect depended on showDownloadsMenu, which churned the
  // download-progress listener and could drop in-flight progress events.)
  useEffect(() => {
    const api = window.electronAPI;
    if (!api) return;

    const removeShowDialogListener = api.onShowDownloadDialog(async (page) => {
      const current = intent.begin();
      setShowDialog(true);
      setLoading(true);
      setVideoInfo(null);

      let extractedData: ExtractedData | null = null;
      if (webviewRef.current) {
        try {
          extractedData = await webviewRef.current.executeJavaScript(`
               (() => {
                 const videos = Array.from(document.querySelectorAll('video'))
                   .map(v => v.src)
                   .filter(src => src && !src.startsWith('blob:'));

                 const sources = Array.from(document.querySelectorAll('video source'))
                   .map(s => s.src)
                   .filter(src => src && !src.startsWith('blob:'));

                 let episodes = [];
                 let thumbnail = null;
                 if (typeof window.__INITIAL_STATE__ !== 'undefined') {
                   const state = window.__INITIAL_STATE__;

                   // Extract Thumbnail
                   if (state.videoData && state.videoData.pic) thumbnail = state.videoData.pic;
                   else if (state.epInfo && state.epInfo.cover) thumbnail = state.epInfo.cover;

                   if (thumbnail && thumbnail.startsWith('//')) thumbnail = 'https:' + thumbnail;

                   // Extract Multi-P
                   if (state.videoData && state.videoData.pages && state.videoData.pages.length > 1) {
                     episodes = state.videoData.pages.map(p => ({
                       id: String(p.cid),
                       title: p.part || \`P\${p.page}\`,
                       url: window.location.href.split('?')[0] + '?p=' + p.page
                     }));
                   }
                   // Extract Bangumi
                   else if (state.epList && state.epList.length > 1) {
                     episodes = state.epList.map(ep => ({
                       id: String(ep.bvid || ep.id),
                       title: (ep.titleFormat || '') + ' ' + (ep.longTitle || ep.title || ''),
                       url: 'https://www.bilibili.com/bangumi/play/ep' + ep.id
                     }));
                   }
                   // Extract UGC Season (UP Collections)
                   else if (state.ugc_season && state.ugc_season.sections) {
                     state.ugc_season.sections.forEach(sec => {
                       if (sec.episodes) {
                         sec.episodes.forEach(ep => {
                           episodes.push({
                             id: String(ep.cid),
                             title: ep.title || (ep.arc && ep.arc.title) || 'Episode',
                             url: 'https://www.bilibili.com/video/' + ep.bvid
                           });
                         });
                       }
                     });
                   }
                 }

                 return {
                   isBilibiliLogin: document.cookie.includes('SESSDATA'),
                   playinfoStr: typeof window.__playinfo__ !== 'undefined' ? JSON.stringify(window.__playinfo__) : null,
                   episodes: episodes.length > 1 ? episodes : null,
                   thumbnail: thumbnail,
                   videos: [...new Set([...videos, ...sources])],
                   title: document.title
                 };
               })();
             `);
        } catch (e) {
          console.error('DOM Extraction failed', e);
        }
      }

      // A newer click superseded this one — drop the stale result.
      if (!current()) return;

      const result = await api.getVideoInfo(page.url, extractedData, page).catch((e: Error) => ({ success: false as const, error: e.message }));

      if (!current()) return;

      if (result.success) {
        if (result.data.isPlaylist) {
          setLoading(false);
          setVideoInfo(result.data);
          setSelectedEpisodes(new Set((result.data.episodes ?? []).map((e) => e.id)));
        } else if (settingsRef.current.autoDownloadHighestQuality) {
          const best = pickBestFormat(result.data.formats ?? []);
          setLoading(false);
          setShowDialog(false);
          if (best) {
            api.downloadVideo(result.data, best.format_id).then((r) => {
              if (r?.taskId) downloadMetaRef.current.set(r.taskId, { videoInfo: result.data, formatId: best.format_id });
              else alert(r.error || 'Could not queue download');
            }).catch(e => alert(e.message));
          }
          if (!showDownloadsMenuRef.current) setShowDownloadsMenu(true);
        } else {
          setLoading(false);
          setVideoInfo(result.data);
        }
      } else {
        setLoading(false);
        alert('解析失败: ' + result.error);
        setShowDialog(false);
      }
    });

    const removeDownloadProgressListener = api.onDownloadProgress((data: DownloadProgress) => {
      setDownloads((prev) => {
        const index = prev.findIndex((d) => d.id === data.id);
        if (index >= 0) {
          const next = [...prev];
          next[index] = { ...next[index], ...data };
          return next;
        }
        return [data, ...prev];
      });
      // Keep retry meta only for non-terminal failures; drop on success.
      if (data.status === 'completed') {
        downloadMetaRef.current.delete(data.id);
        episodes.forget(data.id);
      }
    });

    return () => {
      intent.cancel();
      removeShowDialogListener();
      removeDownloadProgressListener();
    };
  }, [intent, episodes]);

  // Webview navigation listeners — subscribe once. (The previous new-window
  // listener was redundant: main's setWindowOpenHandler already routes window.open
  // into the same webview, and it was never removed in cleanup.)
  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview) return;
    const handleNavigate = (e: Event) => {
      const nav = e as Event & { url: string; isMainFrame?: boolean };
      if (nav.isMainFrame === false) return;
      intent.cancel();
      setShowDialog(false);
      setUrl(nav.url);
    };
    webview.addEventListener('did-navigate', handleNavigate);
    webview.addEventListener('did-navigate-in-page', handleNavigate);
    return () => {
      webview.removeEventListener('did-navigate', handleNavigate);
      webview.removeEventListener('did-navigate-in-page', handleNavigate);
    };
  }, [intent]);

  const toggleDownloadsMenu = () => {
    setShowDownloadsMenu(!showDownloadsMenu);
    setShowSettings(false);
  };

  const toggleSettingsMenu = () => {
    setShowSettings(!showSettings);
    setShowDownloadsMenu(false);
  };

  const handleNavigate = (e: React.FormEvent) => {
    e.preventDefault();
    let finalUrl = url;
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      finalUrl = `https://${url}`;
    }
    webviewRef.current?.loadURL(finalUrl);
  };

  const handleDownload = async (formatId: string) => {
    const api = window.electronAPI;
    if (api && videoInfo) {
      const res = await api.downloadVideo(videoInfo, formatId).catch((e: Error) => ({ success: false, error: e.message, taskId: undefined }));
      if (!res.success) { alert(res.error); return; }
      if (res?.taskId) downloadMetaRef.current.set(res.taskId, { videoInfo, formatId });
      closeDialog();
    }
  };

  const cancelDownload = (id: string) => {
    window.electronAPI?.cancelDownload(id);
  };

  const retryDownload = async (d: DownloadProgress) => {
    const api = window.electronAPI;
    if (api && episodes.retry(d.id, api, writeEpisode)) return;
    const meta = downloadMetaRef.current.get(d.id);
    if (!api || !meta) return;
    const res = await api.downloadVideo(meta.videoInfo, meta.formatId).catch((e: Error) => ({ success: false, error: e.message, taskId: undefined }));
    if (!res.taskId) {
      writeEpisode({ ...d, status: 'error', error: res.error || 'Could not queue download' });
      return;
    }
    setDownloads(prev => prev.filter(x => x.id !== d.id));
    downloadMetaRef.current.delete(d.id);
    downloadMetaRef.current.set(res.taskId, meta);
  };

  const dismissDownload = (id: string) => {
    episodes.forget(id);
    setDownloads((prev) => prev.filter((x) => x.id !== id));
    downloadMetaRef.current.delete(id);
  };

  // Filter out formats that don't have video or are too low quality
  const formats: VideoFormat[] = (videoInfo?.formats || []).filter(
    (f) => f.vcodec !== 'none' && f.resolution !== 'audio only',
  );

  return (
    <div className="flex flex-col w-screen h-screen bg-slate-950 overflow-hidden text-sm text-slate-200">
      {/* Browser Top Bar */}
      <div className="flex items-center h-16 px-4 gap-2 bg-slate-900/60 backdrop-blur-xl border-b border-white/5 shadow-[0_4px_30px_rgba(0,0,0,0.3)] z-10">
        <div className="flex gap-1 mr-2">
          <button
            onClick={() => webviewRef.current?.goBack()}
            className="p-2 rounded-full hover:bg-white/10 transition-all text-slate-400 hover:text-white"
            title="Go Back"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" /></svg>
          </button>
          <button
            onClick={() => webviewRef.current?.goForward()}
            className="p-2 rounded-full hover:bg-white/10 transition-all text-slate-400 hover:text-white"
            title="Go Forward"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" /></svg>
          </button>
          <button
            onClick={() => webviewRef.current?.reload()}
            className="p-2 rounded-full hover:bg-white/10 transition-all text-slate-400 hover:text-white"
            title="Reload"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
          </button>
        </div>

        <form onSubmit={handleNavigate} className="flex-1 flex items-center relative group">
          <div className="absolute -inset-0.5 bg-gradient-to-r from-blue-500 to-purple-500 rounded-full blur opacity-30 group-hover:opacity-60 transition duration-500"></div>
          <input
            type="text"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            className="relative w-full px-5 py-2.5 bg-slate-800/80 rounded-full border border-white/10 outline-none focus:ring-2 focus:ring-blue-500/50 text-slate-200 placeholder-slate-500 backdrop-blur-md transition-all shadow-inner"
            placeholder="Search or enter website name"
          />
        </form>

        <div className="ml-4 flex gap-2">
          <button
            onClick={toggleDownloadsMenu}
            className="relative inline-flex h-10 overflow-hidden rounded-full p-[1px] focus:outline-none focus:ring-2 focus:ring-slate-400 focus:ring-offset-2 focus:ring-offset-slate-50"
          >
            {downloads.some(d => d.status === 'downloading' || d.status === 'merging') && (
              <span className="absolute inset-[-1000%] animate-[spin_2s_linear_infinite] bg-[conic-gradient(from_90deg_at_50%_50%,#E2CBFF_0%,#393BB2_50%,#E2CBFF_100%)]" />
            )}
            <span className={`inline-flex h-full w-full cursor-pointer items-center justify-center rounded-full px-5 py-1 text-sm font-medium text-white backdrop-blur-3xl transition-colors ${showDownloadsMenu ? 'bg-slate-800' : 'bg-slate-950 hover:bg-slate-900'}`}>
              Downloads
              {downloads.length > 0 && (
                <span className="ml-2 bg-blue-500 text-white text-xs px-2 py-0.5 rounded-full">{downloads.filter(d => ['queued','resolving','downloading','merging'].includes(d.status)).length}</span>
              )}
            </span>
          </button>
          <button
            onClick={toggleSettingsMenu}
            className={`relative inline-flex h-10 w-10 items-center justify-center overflow-hidden rounded-full p-[1px] focus:outline-none focus:ring-2 focus:ring-slate-400 focus:ring-offset-2 focus:ring-offset-slate-50 transition-colors ${showSettings ? 'bg-slate-800' : 'bg-slate-950 hover:bg-slate-900 border border-white/10'}`}
          >
            <span className="text-white">⚙️</span>
          </button>
        </div>
      </div>

      {/* Webview takes full remaining space */}
      <div className="flex-1 w-full bg-slate-950 relative">
        {window.electronAPI && (
          <webview
            ref={webviewRef}
            src="https://www.google.com"
            preload={injectPath}
            className="w-full h-full border-none outline-none"
            allowpopups={true}
          />
        )}
      </div>

      {/* Downloads Overlay Panel */}
      {showDownloadsMenu && (
        <div className="absolute top-16 right-4 w-96 max-h-[80vh] bg-slate-900/90 backdrop-blur-2xl border border-white/10 shadow-[0_10px_40px_rgba(0,0,0,0.5)] rounded-2xl z-40 overflow-hidden flex flex-col animate-slide-up-fade">
          <div className="p-4 border-b border-white/10 flex justify-between items-center bg-slate-800/50">
            <h3 className="font-bold text-white">Download Manager</h3>
            <button onClick={() => window.electronAPI.openDownloadsFolder()} className="text-xs text-blue-400 hover:text-blue-300 font-medium">Open Folder</button>
          </div>
          <div className="overflow-y-auto flex-1 p-2 space-y-2">
            {downloads.length === 0 ? (
              <div className="py-8 text-center text-slate-500 text-sm">No downloads yet.</div>
            ) : (
              downloads.map((d) => (
                <div key={d.id} className="bg-slate-800/50 rounded-xl p-3 border border-white/5 relative overflow-hidden group">
                  <div className="flex gap-3 relative z-10">
                    {d.thumbnail
                      ? <img src={d.thumbnail} alt="" className="w-16 h-12 object-cover rounded-md shrink-0 bg-slate-900" />
                      : <div aria-hidden="true" className="w-16 h-12 grid place-items-center rounded-md shrink-0 bg-slate-900 text-slate-500">▶</div>}
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-bold text-slate-200 truncate" title={d.title}>{d.title}</div>
                      <div className="text-xs text-slate-400 flex justify-between mt-1">
                        <span className="capitalize text-blue-400">{d.status}</span>
                        <span>{d.progress}%</span>
                      </div>

                      {/* Progress bar */}
                      <div className="w-full bg-slate-900 rounded-full h-1.5 mt-2 overflow-hidden border border-white/5">
                        <div
                          className={`h-full rounded-full transition-all duration-300 ${d.status === 'completed' ? 'bg-emerald-500' : d.status === 'error' ? 'bg-rose-500' : d.status === 'cancelled' ? 'bg-slate-600' : 'bg-gradient-to-r from-blue-500 to-purple-500'}`}
                          style={{ width: `${Math.max(0, Math.min(100, d.progress))}%` }}
                        ></div>
                      </div>

                      {d.status === 'error' && <p role="alert" className="mt-1 text-xs text-rose-300 break-words">{d.error || d.eta}</p>}
                      {/* ETA / Speed or Actions */}
                      <div className="text-[10px] text-slate-500 mt-1.5 flex justify-between items-center">
                        {(d.status === 'downloading' || d.status === 'merging') ? (
                          <>
                            <span>{d.speed}</span>
                            <span className="flex items-center gap-2">
                              <span>{d.eta}</span>
                              <button onClick={() => cancelDownload(d.id)} title="Cancel" className="text-rose-400 hover:text-rose-300 font-medium px-1.5 rounded bg-rose-500/10 hover:bg-rose-500/20 transition-colors">✕</button>
                            </span>
                          </>
                        ) : d.status === 'completed' ? (
                          <button onClick={() => window.electronAPI.openFile(d.filePath ?? '')} className="text-emerald-400 hover:text-emerald-300 font-medium px-2 py-0.5 rounded bg-emerald-500/10">Play File</button>
                        ) : d.status === 'error' || d.status === 'cancelled' ? (
                          <span className="flex gap-2">
                            <button onClick={() => retryDownload(d)} className="text-xs text-blue-400 hover:text-blue-300 font-medium px-2 py-1 rounded bg-blue-500/10 hover:bg-blue-500/20 transition-colors">Retry</button>
                            <button onClick={() => dismissDownload(d.id)} className="text-xs text-slate-400 hover:text-slate-200 font-medium px-2 py-1 rounded bg-slate-500/10 hover:bg-slate-500/20 transition-colors">Dismiss</button>
                          </span>
                        ) : (
                          <span className="text-slate-400">{d.eta}</span>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* Settings Overlay Panel */}
      {showSettings && (
        <div className="absolute top-16 right-4 w-[400px] max-h-[80vh] bg-slate-900/90 backdrop-blur-2xl border border-white/10 shadow-[0_10px_40px_rgba(0,0,0,0.5)] rounded-2xl z-40 overflow-hidden flex flex-col animate-slide-up-fade">
          <div className="p-4 border-b border-white/10 flex justify-between items-center bg-slate-800/50">
            <h3 className="font-bold text-white flex items-center gap-2">⚙️ Settings</h3>
          </div>
          <div className="overflow-y-auto flex-1 p-5 space-y-6">

            <div className="space-y-3">
              <label className="text-sm font-medium text-slate-300">Download Location</label>
              <div className="flex gap-2">
                <div className="flex-1 bg-slate-950/50 border border-white/10 rounded-xl px-3 py-2 text-xs text-slate-400 truncate flex items-center" title={settings.downloadDirectory}>
                  {settings.downloadDirectory}
                </div>
                <button
                  onClick={async () => {
                    const newPath = await window.electronAPI.selectDirectory();
                    if (newPath) saveSettings({ ...settings, downloadDirectory: newPath });
                  }}
                  className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium rounded-xl transition-colors shadow-lg shadow-blue-900/20"
                >
                  Change
                </button>
              </div>
            </div>

            <div className="space-y-3 pt-4 border-t border-white/5">
              <div className="flex items-center justify-between">
                <div>
                  <label className="text-sm font-medium text-slate-300 block">Auto-Download Highest Quality</label>
                  <span className="text-xs text-slate-500 mt-1 block">Skip the format selection dialog</span>
                </div>
                <button
                  onClick={() => saveSettings({ ...settings, autoDownloadHighestQuality: !settings.autoDownloadHighestQuality })}
                  className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${settings.autoDownloadHighestQuality ? 'bg-blue-500' : 'bg-slate-700'}`}
                >
                  <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${settings.autoDownloadHighestQuality ? 'translate-x-6' : 'translate-x-1'}`} />
                </button>
              </div>
            </div>

          </div>
        </div>
      )}

      {/* Download Dialog Overlay */}
      {showDialog && (
        <div className="absolute inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-xl">
          <div className="bg-slate-900/80 border border-white/10 rounded-3xl shadow-[0_0_50px_rgba(59,130,246,0.15)] w-full max-w-xl overflow-hidden flex flex-col max-h-[85vh] animate-slide-up-fade backdrop-blur-2xl">
              <div className="p-6 border-b border-white/5 relative overflow-hidden shrink-0">
                <div className="absolute top-0 left-0 w-full h-1 bg-gradient-to-r from-blue-500 via-purple-500 to-blue-500 animate-gradient-x"></div>
              <div className="flex justify-between items-center mb-6">
                <h2 className="text-xl font-bold text-white tracking-wide">Download Quality</h2>
                <button onClick={closeDialog} aria-label="Close quality dialog" className="text-slate-400 hover:text-white transition-colors bg-white/5 hover:bg-white/10 p-2 rounded-full">
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
                </button>
              </div>

              {loading ? (
                <div className="flex flex-col items-center justify-center py-12">
                  <div className="relative w-16 h-16">
                    <div className="absolute inset-0 rounded-full border-4 border-slate-700"></div>
                    <div className="absolute inset-0 rounded-full border-4 border-blue-500 border-t-transparent animate-spin"></div>
                  </div>
                  <p className="text-slate-400 mt-6 animate-pulse">Analyzing video formats...</p>
                </div>
              ) : videoInfo ? (
                <div className="flex gap-5 items-center group">
                  <div className="relative rounded-xl overflow-hidden shadow-2xl border border-white/10 shrink-0 bg-slate-800">
                    <div className="absolute inset-0 bg-gradient-to-t from-black/60 to-transparent opacity-0 group-hover:opacity-100 transition-opacity"></div>
                    <img src={videoInfo.thumbnail || 'https://via.placeholder.com/320x180/0f172a/475569?text=Video'} alt="Thumbnail" referrerPolicy="no-referrer" className="w-40 h-24 object-cover" />
                  </div>
                  <div className="flex-1 overflow-hidden">
                    <h3 className="font-bold text-slate-100 text-lg leading-tight line-clamp-2 mb-2" title={videoInfo.title}>{videoInfo.title}</h3>
                    <div className="flex items-center gap-3">
                      <span className="px-2.5 py-1 rounded-md bg-blue-500/10 text-blue-400 text-xs font-semibold uppercase tracking-wider border border-blue-500/20">{videoInfo.extractor_key}</span>
                      <span className="text-slate-400 text-sm font-medium">{videoInfo.duration_string}</span>
                    </div>
                  </div>
                </div>
              ) : null}
            </div>

            {!loading && videoInfo && (
              <div className="p-6 overflow-y-auto bg-slate-900/40 flex-1">
                {videoInfo.isPlaylist ? (
                  <>
                    <div className="flex justify-between items-center mb-4">
                      <h4 className="text-xs font-bold text-slate-500 uppercase tracking-widest">Select Episodes ({selectedEpisodes.size}/{videoInfo.episodes?.length ?? 0})</h4>
                      <button
                        onClick={() => {
                          const all = videoInfo.episodes ?? [];
                          if (selectedEpisodes.size === all.length) {
                            setSelectedEpisodes(new Set());
                          } else {
                            setSelectedEpisodes(new Set(all.map((e) => e.id)));
                          }
                        }}
                        className="text-xs font-medium text-blue-400 hover:text-blue-300"
                      >
                        {selectedEpisodes.size === (videoInfo.episodes?.length ?? 0) ? 'Deselect All' : 'Select All'}
                      </button>
                    </div>

                    <div className="space-y-2 mb-6 max-h-60 overflow-y-auto pr-2 custom-scrollbar">
                      {videoInfo.episodes?.map((ep) => (
                        <label key={ep.id} className={`flex items-center gap-3 p-3 rounded-xl border cursor-pointer transition-colors ${selectedEpisodes.has(ep.id) ? 'bg-blue-500/10 border-blue-500/30' : 'bg-slate-800/30 border-white/5 hover:bg-slate-800'}`}>
                          <input
                            type="checkbox"
                            checked={selectedEpisodes.has(ep.id)}
                            onChange={(e) => {
                              const newSet = new Set(selectedEpisodes);
                              if (e.target.checked) newSet.add(ep.id);
                              else newSet.delete(ep.id);
                              setSelectedEpisodes(newSet);
                            }}
                            className="w-4 h-4 rounded text-blue-500 bg-slate-900 border-slate-700 focus:ring-blue-500 focus:ring-offset-slate-900"
                          />
                          <span className="text-sm text-slate-200 font-medium truncate flex-1" title={ep.title}>{ep.title}</span>
                        </label>
                      ))}
                    </div>

                    <button
                      onClick={() => {
                        const api = window.electronAPI;
                        setShowDialog(false);
                        if (!showDownloadsMenuRef.current) setShowDownloadsMenu(true);
                        const selectedList = (videoInfo.episodes ?? []).filter((e) => selectedEpisodes.has(e.id));
                        for (const ep of selectedList) episodes.submit(ep, api, writeEpisode);
                      }}
                      disabled={selectedEpisodes.size === 0}
                      className="w-full py-3.5 bg-gradient-to-r from-blue-600 to-purple-600 hover:from-blue-500 hover:to-purple-500 disabled:from-slate-700 disabled:to-slate-700 disabled:text-slate-500 text-white rounded-xl font-bold text-sm shadow-[0_0_20px_rgba(59,130,246,0.3)] transition-all transform hover:scale-[1.02] active:scale-95"
                    >
                      Download Selected ({selectedEpisodes.size})
                    </button>
                  </>
                ) : (
                  <>
                    <div className="flex items-center justify-between mb-4">
                      <h4 className="text-xs font-bold text-slate-500 uppercase tracking-widest">Available Streams</h4>
                      {videoInfo.extractor_key === 'Bilibili' && videoInfo.isBilibiliLogin === false && (
                        <div className="text-xs font-medium text-amber-400 bg-amber-400/10 px-3 py-1.5 rounded-full border border-amber-400/20 flex items-center gap-2 animate-pulse shadow-[0_0_15px_rgba(251,191,36,0.15)]">
                          <span className="relative flex h-2 w-2">
                            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75"></span>
                            <span className="relative inline-flex rounded-full h-2 w-2 bg-amber-500"></span>
                          </span>
                          请在内置浏览器登录 Bilibili 以解锁 1080p
                        </div>
                      )}
                    </div>
                    <div className="space-y-3">
                      {formats.map((format) => (
                        <div key={format.format_id} className="flex items-center justify-between p-4 bg-slate-800/50 border border-white/5 rounded-2xl hover:border-blue-500/50 hover:bg-slate-800 transition-all group hover:shadow-[0_0_20px_rgba(59,130,246,0.1)]">
                          <div>
                            <div className="font-bold text-slate-200 text-base mb-1 group-hover:text-blue-400 transition-colors">{format.format_note || format.resolution}</div>
                            <div className="text-xs text-slate-500 font-medium">
                              <span className="uppercase">{format.ext}</span>
                              <span className="mx-2 opacity-50">•</span>
                              {format.vcodec !== 'none' ? <span className="text-slate-400">Video ({format.vcodec})</span> : ''}
                              {format.acodec !== 'none'
                                ? <span className="text-slate-400 ml-1">+ Audio</span>
                                : format.audioUrl
                                  ? <span className="text-emerald-400 ml-1">(+ Auto Audio Merge)</span>
                                  : <span className="text-rose-400 ml-1">(No Audio)</span>}
                            </div>
                          </div>
                          <button
                            onClick={() => handleDownload(format.format_id)}
                            className="px-5 py-2.5 bg-gradient-to-r from-blue-600 to-purple-600 text-white rounded-xl opacity-0 group-hover:opacity-100 transition-all hover:shadow-[0_0_15px_rgba(59,130,246,0.5)] font-bold text-sm transform hover:scale-105 active:scale-95"
                          >
                            Download
                          </button>
                        </div>
                      ))}
                      {formats.length === 0 && <p className="text-gray-500 text-center py-4">No video formats found.</p>}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
