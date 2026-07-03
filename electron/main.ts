import { app, BrowserWindow, ipcMain, shell, dialog, nativeTheme, session } from 'electron';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import ffmpegStatic from 'ffmpeg-static';
console.log('Electron main process starting...');
import path from 'node:path';
import youtubedl from 'youtube-dl-exec';
import type { VideoInfo, VideoFormat, DownloadProgress, AppSettings } from '../src/shared/types';

// ffmpeg-static is bundled by Vite, so its `__dirname`-based path resolves
// relative to dist-electron (dev) or app.asar (prod). Both need rewriting:
//  - dev:  dist-electron  -> node_modules/ffmpeg-static
//  - prod: app.asar       -> app.asar.unpacked  (electron-builder auto-unpacks the binary)
function getFFmpegPath(): string {
  let p = ffmpegStatic as string;
  if (p.includes('dist-electron')) {
    p = p.replace('dist-electron', path.join('node_modules', 'ffmpeg-static'));
  }
  if (p.includes('app.asar')) {
    p = p.replace('app.asar', 'app.asar.unpacked');
  }
  return p;
}

// youtube-dl-exec is external (not bundled); its constants resolve the yt-dlp
// binary at runtime. Only the prod asar -> asar.unpacked rewrite is needed.
function getYtDlpPath(): string {
  const p = youtubedl.constants?.YOUTUBE_DL_PATH || 'yt-dlp';
  if (p.includes('app.asar')) {
    return p.replace('app.asar', 'app.asar.unpacked');
  }
  return p;
}

const customYoutubedl = youtubedl.create ? youtubedl.create(getYtDlpPath()) : youtubedl;

const MAX_CONCURRENT_DOWNLOADS = 8;
let activeDownloads = 0;

interface QueueItem {
  taskId: string;
  run: () => void;
  cancelled: boolean;
  cleanup?: () => void;
}
const downloadQueue: QueueItem[] = [];

/** Running download cancellers (process.kill), keyed by taskId. */
const activeCancellers = new Map<string, () => void>();
/** Task ids cancelled by the user; lets close handlers suppress spurious errors. */
const cancelledTaskIds = new Set<string>();
/** Output paths reserved during setup so concurrent same-named downloads don't
 *  both pick the same finalPath and overwrite each other (TOCTOU race). */
const reservedPaths = new Set<string>();

function processDownloadQueue() {
  while (activeDownloads < MAX_CONCURRENT_DOWNLOADS && downloadQueue.length > 0) {
    const task = downloadQueue.shift()!;
    if (task.cancelled) {
      // Dropped while waiting — release its reserved path + cookie file
      // (executeDownload's cleanup branch is unreachable since run() isn't called).
      task.cleanup?.();
      continue;
    }
    activeDownloads++;
    try {
      task.run();
    } catch (e) {
      // executeDownload threw synchronously before binding finalize — release
      // everything it would have cleaned up so the queue doesn't stall at MAX.
      console.error('executeDownload threw synchronously:', e);
      activeDownloads--;
      task.cleanup?.();
      win?.webContents.send('download-progress', { id: task.taskId, status: 'error', eta: 'Internal error' });
      // while loop continues to the next task
    }
  }
}

// Fetch the Bilibili video page HTML in the main process and extract playinfo.
// Used when the renderer has no extractedData (e.g. playlist episodes), so they
// still take the fast DASH-direct path instead of falling back to yt-dlp.
// Best-effort: any failure returns nulls and the caller falls back to yt-dlp.
async function fetchBilibiliPageData(targetUrl: string) {
  try {
    const res = await session.defaultSession.fetch(targetUrl, {
      credentials: 'include',
      redirect: 'follow',
    });
    const html = await res.text();
    const playinfoMatch = html.match(/window\.__playinfo__\s*=\s*(\{[\s\S]*?\})\s*<\/script>/);
    const playinfoStr = playinfoMatch ? playinfoMatch[1] : null;
    const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/);
    const thumbMatch =
      html.match(/<meta\s+property="og:image"\s+content="([^"]*)"/i) ||
      html.match(/<meta\s+content="([^"]*)"\s+property="og:image"/i);
    const cookies = await session.defaultSession.cookies.get({ url: 'https://www.bilibili.com' });
    return {
      playinfoStr,
      title: titleMatch ? titleMatch[1] : '',
      thumbnail: thumbMatch ? thumbMatch[1] : '',
      isBilibiliLogin: cookies.some((c) => c.name === 'SESSDATA'),
    };
  } catch (e) {
    console.warn('fetchBilibiliPageData failed, will fall back to yt-dlp:', e);
    return { playinfoStr: null, title: '', thumbnail: '', isBilibiliLogin: false };
  }
}

// Global sniffer to store recent video URLs detected via network requests
export const sniffedVideoUrls: Set<string> = new Set();

/** True only for http(s) URLs pointing at a public (non-local/private) host.
 *  Stops sniffed or DOM-extracted media URLs from turning the privileged main
 *  process into a blind-SSRF client (internal IPs, cloud metadata, file://). */
function isPrivateIPv4(host: string): boolean {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [parseInt(m[1]), parseInt(m[2])];
  return a === 0 || a === 10 || a === 127
    || (a === 169 && b === 254) // link-local + cloud metadata (169.254.169.254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168);
}

function isPublicHttpUrl(raw: string): boolean {
  let parsed: URL;
  try { parsed = new URL(raw); } catch { return false; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  // Strip brackets around IPv6 literals ([::1]) — URL.hostname keeps them for IPv6.
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1' || host === '::') return false;
  // IPv4-mapped IPv6 (::ffff:a.b.c.d) — judge the embedded IPv4.
  const mapped = host.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mapped) return !isPrivateIPv4(mapped[1]);
  // Plain IPv4.
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return !isPrivateIPv4(host);
  // Native IPv6 private ranges: ULA fc00::/7, link-local fe80::/10.
  if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return false;
  return true;
}

// Do NOT append 'ignore-certificate-errors' and do NOT register a
// certificate-error handler that callback(true)s — either would let any
// MITM impersonate HTTPS sites, including the Bilibili login page where
// SESSDATA is submitted. Let Electron reject invalid certs by default.
//
// (Kept: disable PostQuantumKeyAgreement only for local proxy/firewall
//  compatibility — this affects key agreement, NOT certificate validation.)
app.commandLine.appendSwitch('disable-features', 'PostQuantumKeyAgreement');

process.env.APP_ROOT = path.join(__dirname, '..');
nativeTheme.themeSource = 'dark';

// Mask the Electron user agent to prevent websites from blocking or dropping connections
app.userAgentFallback = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// The built directory structure
//
// ├─┬─┬ dist
// │ │ └── index.html
// │ │
// │ ├─┬ dist-electron
// │ │ ├── main.js
// │ │ └── preload.js
// │
export const VITE_DEV_SERVER_URL = process.env['VITE_DEV_SERVER_URL'];
export const MAIN_DIST = path.join(process.env.APP_ROOT, 'dist-electron');
export const RENDERER_DIST = path.join(process.env.APP_ROOT, 'dist');

process.env.VITE_PUBLIC = VITE_DEV_SERVER_URL ? path.join(process.env.APP_ROOT, 'public') : RENDERER_DIST;

let win: BrowserWindow | null;
function createWindow() {
  // Do NOT strip Content-Security-Policy from responses. The old code
  // deleted CSP on every loaded site to let the injected button's <style>
  // through, but that also removed CSP's inline-script/XSS protection for
  // every remote page and the main window. inject.ts builds the button via
  // DOM APIs; if a site's CSP blocks the <style>, the button still works.
  console.log('Creating window...');
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    show: true,
    center: true,
    icon: path.join(process.env.VITE_PUBLIC, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      webviewTag: true,
      devTools: false
    },
  });
  console.log('Window created');

  // Load the React UI (App shell)
  if (VITE_DEV_SERVER_URL) {
    win.loadURL(VITE_DEV_SERVER_URL);
  } else {
    win.loadFile(path.join(RENDERER_DIST, 'index.html'));
  }

  // Ensure window is shown
  win.once('ready-to-show', () => {
    win?.show();
  });
}

// Handle download trigger
  ipcMain.on('trigger-download-menu', async (event, url) => {
    // Send message to React UI to show the download dialog
    win?.webContents.send('show-download-dialog', url);
  });

  ipcMain.on('get-inject-path-sync', (event) => {
    try {
      const injectPath = path.join(__dirname, 'inject.js').replace(/\\/g, '/');
      event.returnValue = `file:///${injectPath}`;
    } catch {
      event.returnValue = '';
    }
  });

  // --- Settings Manager ---
  const settingsPath = path.join(app.getPath('userData'), 'settings.json');
  
  const defaultSettings = {
    downloadDirectory: app.getPath('downloads'),
    autoDownloadHighestQuality: false
  };

  function getSettings() {
    try {
      if (fs.existsSync(settingsPath)) {
        const data = fs.readFileSync(settingsPath, 'utf-8');
        return { ...defaultSettings, ...JSON.parse(data) };
      }
    } catch (e) {
      console.error('Failed to read settings', e);
    }
    return defaultSettings;
  }

  /** True only if p is an existing directory — guards open-downloads-folder
   *  from shell.openPath-ing an arbitrary file (e.g. a .exe -> RCE). */
  function isSafeDownloadDir(p: unknown): boolean {
    if (!p || typeof p !== 'string') return false;
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  }

  function saveSettings(settings: AppSettings) {
    try {
      if (!isSafeDownloadDir(settings.downloadDirectory)) {
        console.error('Rejected save-settings: downloadDirectory is not an existing directory', settings.downloadDirectory);
        return false;
      }
      fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf-8');
      return true;
    } catch (e) {
      console.error('Failed to save settings', e);
      return false;
    }
  }

  ipcMain.handle('get-settings', () => {
    return getSettings();
  });

  ipcMain.handle('save-settings', (event, settings) => {
    return saveSettings(settings);
  });

  ipcMain.handle('select-directory', async () => {
    if (!win) return null;
    const result = await dialog.showOpenDialog(win, {
      properties: ['openDirectory', 'createDirectory']
    });
    if (!result.canceled && result.filePaths.length > 0) {
      return result.filePaths[0];
    }
    return null;
  });

async function writeCookiesToFile(targetUrl: string = 'https://www.bilibili.com', taskId?: string) {
  let cookies;
  try {
    const parsedUrl = new URL(targetUrl);
    const domainUrl = `${parsedUrl.protocol}//${parsedUrl.hostname}`;
    cookies = await session.defaultSession.cookies.get({ url: domainUrl });
  } catch {
    cookies = await session.defaultSession.cookies.get({ url: 'https://www.bilibili.com' });
  }

  let content = '# Netscape HTTP Cookie File\n# This is a generated file!  Do not edit.\n\n';

  for (const c of cookies) {
    // c.domain may be empty for some cookies; fall back to the request host
    // without throwing (targetUrl can be 'unknown' for edge-case videoInfo).
    const rawDomain = c.domain || (() => { try { return new URL(targetUrl).hostname; } catch { return 'bilibili.com'; } })();
    const domain = rawDomain.startsWith('.') ? rawDomain : `.${rawDomain}`;
    const includeSubdomains = domain.startsWith('.') ? 'TRUE' : 'FALSE';
    const cookiePath = c.path || '/';
    const secure = c.secure ? 'TRUE' : 'FALSE';
    const expiration = c.expirationDate ? Math.floor(c.expirationDate) : 0;
    content += `${domain}\t${includeSubdomains}\t${cookiePath}\t${secure}\t${expiration}\t${c.name}\t${c.value}\n`;
  }

  // Per-task cookie file so concurrent downloads for different sites don't
  // overwrite each other's cookies. Caller deletes it after use.
  const suffix = taskId ? `-${taskId}` : `-${randomUUID()}`;
  const targetPath = path.join(app.getPath('userData'), `site-cookies${suffix}.txt`);
  fs.writeFileSync(targetPath, content);
  return targetPath;
}

  ipcMain.handle('get-video-info', async (event, url, extractedData) => {
    try {
      console.log('Fetching info for:', url);

      // Check if it's a DOM-extracted playlist
      if (extractedData && extractedData.episodes && extractedData.episodes.length > 1) {
         console.log('Detected playlist from DOM:', extractedData.episodes.length, 'episodes');
         return {
           success: true,
           data: {
             isPlaylist: true,
             title: extractedData.title || 'Playlist',
             episodes: extractedData.episodes
           }
         };
      }

      if (url.includes('bilibili.com')) {
        let playinfoStr = extractedData?.playinfoStr;
        let title = extractedData?.title;
        let thumbnail = extractedData?.thumbnail;
        let isBilibiliLogin = extractedData?.isBilibiliLogin;

        // No renderer DOM data (e.g. a playlist episode URL): fetch the page
        // ourselves so the episode still takes the fast DASH-direct path.
        if (!playinfoStr) {
          console.log('No extractedData; fetching Bilibili page from main process');
          const fetched = await fetchBilibiliPageData(url);
          playinfoStr = fetched.playinfoStr;
          if (!title) title = fetched.title;
          if (!thumbnail) thumbnail = fetched.thumbnail;
          if (isBilibiliLogin === undefined) isBilibiliLogin = fetched.isBilibiliLogin;
        }

        // Parse defensively: a malformed playinfo must NOT abort the whole
        // handler. We fall through to yt-dlp below instead.
        let playinfo: Record<string, unknown> | null = null;
        if (playinfoStr && playinfoStr !== 'undefined') {
          try {
            playinfo = JSON.parse(playinfoStr);
          } catch (e) {
            console.warn('playinfo JSON parse failed, falling back to yt-dlp', e);
          }
        }

        if (playinfo && playinfo.data && playinfo.data.dash && Array.isArray(playinfo.data.dash.video) && playinfo.data.dash.video.length > 0) {
          console.log('playinfo data is valid');

          const formats: VideoFormat[] = [];

          let bestAudioUrl = '';
          if (playinfo.data.dash.audio && playinfo.data.dash.audio.length > 0) {
            // Copy before sorting so we don't mutate the parsed playinfo object.
            const sortedAudio = [...playinfo.data.dash.audio].sort((a, b) => b.bandwidth - a.bandwidth);
            bestAudioUrl = sortedAudio[0].baseUrl;
          }

          for (const v of playinfo.data.dash.video) {
            let note = `${v.height}p`;
            // Treat ~60fps and above as high-framerate (covers 59.94/60/120).
            if (Number(v.frameRate) >= 59) note += ' 60FPS';

            // Map codec names to human readable formats
            let codecName = 'AVC (H.264)';
            if (v.codecs && v.codecs.startsWith('hev')) codecName = 'HEVC (H.265)';
            else if (v.codecs && v.codecs.startsWith('av01')) codecName = 'AV1';

            note += ` / ${codecName}`;

            formats.push({
              format_id: `bilibili-${v.id}-${v.codecs}`,
              ext: 'mp4',
              vcodec: codecName,
              acodec: bestAudioUrl ? 'mp4a' : 'none',
              resolution: `${v.width}x${v.height}`,
              format_note: note,
              fps: v.frameRate ? parseFloat(v.frameRate) : 30,
              url: v.baseUrl,
              audioUrl: bestAudioUrl
            });
          }

          const duration = playinfo.data.timelength ? Math.floor(playinfo.data.timelength / 1000) : (playinfo.data.dash.duration || 0);

          return {
            success: true,
            data: {
              id: 'bilibili-video',
              webpage_url: url,
              title: (title || 'Bilibili Video').replace('_哔哩哔哩_bilibili', '').trim(),
              thumbnail: thumbnail,
              duration: duration,
              duration_string: `${Math.floor(duration / 60)}:${String(duration % 60).padStart(2, '0')}`,
              extractor_key: 'Bilibili',
              isBilibiliLogin: isBilibiliLogin,
              formats: formats
            }
          };
        }
      }

      console.log('Falling back to yt-dlp');
      // Extract cookies and write to Netscape format for yt-dlp (fallback for other sites)
      const cookiePath = await writeCookiesToFile(url);

      let output!: Record<string, unknown>;
      try {
        output = await customYoutubedl(url, {
          dumpSingleJson: true,
          noCheckCertificates: true,
          noWarnings: true,
          preferFreeFormats: true,
          flatPlaylist: true,
          yesPlaylist: true,
          cookies: cookiePath
        });
      } finally {
        // Per-task cookie file: clean up so credentials don't persist on disk.
        fs.promises.unlink(cookiePath).catch(() => {});
      }
      
      if (output._type === 'playlist' && output.entries) {
        console.log('yt-dlp detected playlist with', output.entries.length, 'entries');
        return {
          success: true,
          data: {
            isPlaylist: true,
            title: output.title || 'Playlist',
            episodes: output.entries.map((e) => ({
              id: e.id,
              title: e.title,
              url: e.url || e.webpage_url || url
            }))
          }
        };
      }
      
      // Normalize yt-dlp formats
      const validFormats = (output.formats || []).filter((f) => f.vcodec !== 'none');
      output.formats = validFormats.map((f) => {
        let note = f.format_note || `${f.height || '?'}p`;
        if (f.fps) note += ` ${f.fps}FPS`;
        
        let codecName = f.vcodec || 'Unknown';
        if (codecName.startsWith('avc')) codecName = 'AVC (H.264)';
        else if (codecName.startsWith('hev') || codecName.startsWith('h265')) codecName = 'HEVC (H.265)';
        else if (codecName.startsWith('av01') || codecName.startsWith('vp9')) codecName = codecName.split('.')[0].toUpperCase();
        
        note += ` / ${codecName}`;
        
        return {
          format_id: f.format_id,
          ext: f.ext || 'mp4',
          vcodec: codecName,
          acodec: f.acodec || 'none',
          resolution: f.resolution || (f.width ? `${f.width}x${f.height}` : 'Unknown'),
          format_note: note,
          fps: f.fps || 30,
          url: f.url
        };
      });
      
      // Reverse so highest quality is first
      output.formats.reverse();
      
      if (output.duration && !output.duration_string) {
        output.duration_string = `${Math.floor(output.duration / 60)}:${String(output.duration % 60).padStart(2, '0')}`;
      }
      if (!output.extractor_key) {
        output.extractor_key = 'Generic';
      }

      console.log('yt-dlp output success, formats:', output.formats.length);
      return { success: true, data: output };
    } catch (error) {
      console.error('yt-dlp error:', error);
      
      // Fallback Generic Extractor
      const allVideos = [...new Set([...(extractedData?.videos || []), ...Array.from(sniffedVideoUrls)])]
        .filter(isPublicHttpUrl);

      if (allVideos.length > 0) {
        console.log('Using fallback Generic DOM Extractor with', allVideos.length, 'videos');
        const formats = allVideos.map((vUrl: string, idx: number) => {
          return {
            format_id: `generic-video-${idx}`,
            ext: vUrl.split('.').pop()?.split('?')[0] || 'mp4',
            vcodec: 'Unknown',
            acodec: 'Unknown',
            resolution: 'Scraped Video',
            format_note: 'Direct Link / Generic',
            fps: 30,
            url: vUrl
          };
        });

        return {
          success: true,
          data: {
            id: 'generic-video',
            webpage_url: url,
            title: extractedData?.title || 'Extracted Video',
            thumbnail: '',
            duration: 0,
            duration_string: 'Unknown',
            extractor_key: 'Generic DOM',
            formats: formats
          }
        };
      }

      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('download-video', async (event, videoInfo: VideoInfo, formatId: string) => {
    try {
      const url = videoInfo.webpage_url || videoInfo.url || 'unknown';
      console.log(`Downloading ${url} with format ${formatId}`);

      const taskId = randomUUID();
      const cookiePath = await writeCookiesToFile(url, taskId);
      // Sanitize for Windows: strip illegal chars + control chars, trim
      // trailing spaces/dots (forbidden in NTFS), and cap length.
      const cleanTitle = (videoInfo.title || 'Video')
        .replace(/[\\/:*?"<>|]/g, '')
        // eslint-disable-next-line no-control-regex -- intentional: strip NTFS-illegal control chars
        .replace(/[\x00-\x1f]/g, '') // strip control chars (NTFS-illegal)
        .replace(/[\s.]+$/, '')
        .slice(0, 120) || 'Video';
      const settings = getSettings();
      const downloadDir = isSafeDownloadDir(settings.downloadDirectory)
        ? settings.downloadDirectory
        : app.getPath('downloads');

      // Prevent file name collision by appending (1), (2) etc. if file exists
      // or is already reserved by a concurrent in-flight download (TOCTOU).
      let finalPath = path.join(downloadDir, `${cleanTitle}.mp4`);
      let counter = 1;
      while (fs.existsSync(finalPath) || reservedPaths.has(finalPath)) {
        finalPath = path.join(downloadDir, `${cleanTitle} (${counter}).mp4`);
        counter++;
      }
      reservedPaths.add(finalPath);

      const sendProgress = (patch: Partial<DownloadProgress> & { id: string }) => {
        win?.webContents.send('download-progress', patch);
      };

      // Send initial progress state
      sendProgress({
        id: taskId,
        title: cleanTitle,
        status: 'queued',
        progress: 0,
        speed: '0',
        eta: 'Waiting in queue...',
        thumbnail: videoInfo.thumbnail,
        filePath: finalPath,
      });

      const queueItem: QueueItem = { taskId, cancelled: false, run: () => {} };
      // Release the reserved path + per-task cookie file on any exit path that
      // doesn't go through executeDownload's own cleanup (e.g. cancel while
      // queued). Idempotent so multiple callers are safe.
      let queueCleanedUp = false;
      queueItem.cleanup = () => {
        if (queueCleanedUp) return;
        queueCleanedUp = true;
        reservedPaths.delete(finalPath);
        fs.promises.unlink(cookiePath).catch(() => {});
      };

      const executeDownload = () => {
        // Guard against a cancel that landed between queueing and start.
        if (queueItem.cancelled) {
          activeDownloads--;
          cancelledTaskIds.delete(taskId);
          reservedPaths.delete(finalPath);
          fs.promises.unlink(cookiePath).catch(() => {});
          processDownloadQueue();
          return;
        }
        sendProgress({
          id: taskId,
          title: cleanTitle,
          status: 'downloading',
          progress: 0,
          speed: '0',
          eta: 'Starting...',
          thumbnail: videoInfo.thumbnail,
          filePath: finalPath,
        });

        const onComplete = () => {
          activeDownloads--;
          activeCancellers.delete(taskId);
          reservedPaths.delete(finalPath);
          fs.promises.unlink(cookiePath).catch(() => {});
          processDownloadQueue();
        };

        // Finalize on process close. A user-initiated cancel suppresses the
        // spurious error status (the cancel handler already sent 'cancelled').
        const finalize = (code: number | null) => {
          if (cancelledTaskIds.has(taskId)) {
            cancelledTaskIds.delete(taskId);
          } else if (code === 0) {
            sendProgress({ id: taskId, status: 'completed', progress: 100, eta: 'Finished' });
          } else {
            sendProgress({ id: taskId, status: 'error', eta: 'Failed' });
          }
          onComplete();
        };

        // Bilibili DASH or generic direct-URL download via ffmpeg.
        // The format_id prefix is the source of truth; the old
        // `url.includes('bilibili.com/video/')` check broke bangumi episodes
        // whose URL is /bangumi/play/epXXX.
        if (formatId.startsWith('bilibili-') || formatId.startsWith('generic-video-')) {
          const targetFormat = videoInfo.formats?.find((f) => f.format_id === formatId);

          const videoUrl = targetFormat?.url || '';
          const audioUrl = targetFormat?.audioUrl || '';

          if (videoUrl) {
            // Reject non-public URLs (internal IPs / cloud metadata) before
            // ffmpeg fetches them from the privileged main process — SSRF
            // guard applied consistently with the sniffed/generic paths.
            if (!isPublicHttpUrl(videoUrl) || (audioUrl && !isPublicHttpUrl(audioUrl))) {
              console.error('Blocked non-public download URL:', videoUrl);
              sendProgress({ id: taskId, status: 'error', eta: 'Blocked non-public URL' });
              onComplete();
              return;
            }
            console.log('Downloading via ffmpeg directly:', finalPath);

            const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
            const headers = url.includes('bilibili.com')
              ? `Referer: https://www.bilibili.com\r\nUser-Agent: ${ua}\r\n`
              : `Referer: ${url}\r\nUser-Agent: ${ua}\r\n`;

            const args = ['-y', '-headers', headers, '-i', videoUrl];
            if (audioUrl) {
              args.push('-headers', headers, '-i', audioUrl);
            }
            args.push('-c', 'copy', finalPath);

            const ffmpegProcess = spawn(getFFmpegPath(), args);
            activeCancellers.set(taskId, () => ffmpegProcess.kill());

            // 'error' fires on ENOENT/binary-missing; without a listener Node
            // treats it as an uncaught exception and crashes the main process.
            // Guard against double-finalize since 'close' may also fire.
            let ffmpegFinalized = false;
            const safeFinalize = (code: number | null) => {
              if (ffmpegFinalized) return;
              ffmpegFinalized = true;
              finalize(code);
            };
            ffmpegProcess.on('error', (err) => {
              console.error('ffmpeg spawn error:', err.message);
              safeFinalize(-1);
            });

            // duration 0/unknown is legitimate (generic direct links) — must
            // NOT fall back to 1s or progress saturates at 100% instantly.
            const durationSeconds = (videoInfo.duration && videoInfo.duration > 0) ? videoInfo.duration : 0;

            ffmpegProcess.stderr.on('data', (data) => {
              if (cancelledTaskIds.has(taskId)) return; // cancel won: don't clobber status
              const str = data.toString();
              // Parse progress: time=00:00:15.34 speed=1.23x
              const timeMatch = str.match(/time=(\d{2}):(\d{2}):(\d{2}\.\d+)/);
              const speedMatch = str.match(/speed=\s*([\d.]+)x/);

              if (timeMatch) {
                const h = parseInt(timeMatch[1]);
                const m = parseInt(timeMatch[2]);
                const s = parseFloat(timeMatch[3]);
                const currentSeconds = h * 3600 + m * 60 + s;

                // Unknown duration: report indeterminate progress (0) instead
                // of saturating at 100% and flipping to 'merging'.
                const progress = durationSeconds > 0
                  ? Math.min(100, Math.round((currentSeconds / durationSeconds) * 100))
                  : 0;
                let speed = 'N/A';
                let eta = 'Calculating...';

                if (speedMatch) {
                  const speedMult = parseFloat(speedMatch[1]);
                  speed = speedMult.toFixed(2) + 'x speed';
                  if (durationSeconds > 0) {
                    const remainingSecs = (durationSeconds - currentSeconds) / speedMult;
                    if (remainingSecs > 0) {
                      eta = `${Math.floor(remainingSecs / 60)}m ${Math.floor(remainingSecs % 60)}s remaining`;
                    }
                  }
                }

                sendProgress({
                  id: taskId,
                  progress,
                  speed,
                  eta,
                  status: durationSeconds > 0 && progress >= 100 ? 'merging' : 'downloading',
                });
              }
            });

            ffmpegProcess.on('close', (code) => safeFinalize(code));
            return;
          }
        }

        // yt-dlp path. Progress lines ([download] X%) arrive on stdout (verified
        // against the bundled yt-dlp.exe — they do NOT go to stderr here).
        const ytDlpProcess = customYoutubedl.exec(url, {
          format: `${formatId}+bestaudio[ext=m4a]/bestaudio/best`,
          output: finalPath,
          noCheckCertificates: true,
          mergeOutputFormat: 'mp4',
          noPlaylist: true,
          cookies: cookiePath,
          ffmpegLocation: getFFmpegPath(),
        });
        activeCancellers.set(taskId, () => ytDlpProcess.kill());

        // Mirror the ffmpeg branch: guard against double-finalize and ensure a
        // spawn/reject error still finalizes (otherwise activeDownloads leaks
        // and the UI sticks on 'downloading').
        let ytFinalized = false;
        const safeFinalizeYt = (code: number | null) => {
          if (ytFinalized) return;
          ytFinalized = true;
          finalize(code);
        };
        ytDlpProcess.catch((err) => {
          console.error('yt-dlp process error:', err.message);
          safeFinalizeYt(-1);
        });

        ytDlpProcess.stdout.on('data', (data: Buffer) => {
          if (cancelledTaskIds.has(taskId)) return; // cancel won: don't clobber status
          const str = data.toString();
          const percentMatch = str.match(/\[download\]\s+([\d.]+)%/);
          const speedMatch = str.match(/at\s+([~]?[\d.]+\w+\/s)/);
          const etaMatch = str.match(/ETA\s+([\d:]+)/);

          if (percentMatch) {
            const progress = parseFloat(percentMatch[1]);
            sendProgress({
              id: taskId,
              progress,
              speed: speedMatch ? speedMatch[1] : 'N/A',
              eta: etaMatch ? etaMatch[1] + ' remaining' : 'Calculating...',
              status: progress >= 100 ? 'merging' : 'downloading',
            });
          }
        });

        ytDlpProcess.on('close', (code: number | null) => safeFinalizeYt(code));
      };

      queueItem.run = executeDownload;
      downloadQueue.push(queueItem);
      processDownloadQueue();

      return { success: true, taskId };
    } catch (error) {
      console.error('Download setup error:', error);
      return { success: false, error: error.message };
    }
  });

  // Cancel a running (kill the process) or queued (mark) download. The renderer
  // associates the taskId with the original videoInfo/formatId for retry.
  ipcMain.handle('cancel-download', (event, taskId: string) => {
    const cancel = activeCancellers.get(taskId);
    if (cancel) {
      cancelledTaskIds.add(taskId); // tells finalize() to suppress the spurious error
      win?.webContents.send('download-progress', {
        id: taskId,
        status: 'cancelled',
        progress: 0,
        eta: 'Cancelled',
      });
      cancel();
      return true;
    }
    const queued = downloadQueue.find((i) => i.taskId === taskId);
    if (queued) {
      queued.cancelled = true;
      queued.cleanup?.(); // release reserved path + cookie file (executeDownload won't run)
      win?.webContents.send('download-progress', {
        id: taskId,
        status: 'cancelled',
        progress: 0,
        eta: 'Cancelled',
      });
      processDownloadQueue();
      return true;
    }
    return false; // already completed/unknown — don't overwrite its status
  });

  ipcMain.on('open-downloads-folder', () => {
    const settings = getSettings();
    const dir = settings.downloadDirectory || app.getPath('downloads');
    // Only open a validated directory — never shell.openPath an arbitrary
    // path that could be a file (e.g. .exe -> RCE via default program).
    shell.openPath(isSafeDownloadDir(dir) ? dir : app.getPath('downloads'));
  });

  ipcMain.on('open-file', (event, filePath) => {
    // Basic validation: showItemInFolder doesn't execute files, but reject
    // non-string/empty paths to keep the surface tight and consistent with
    // open-downloads-folder.
    if (typeof filePath !== 'string' || !filePath.trim()) return;
    shell.showItemInFolder(filePath);
  });

app.on('web-contents-created', (event, contents) => {
  // Force disable DevTools from opening
  contents.on('devtools-opened', () => {
    contents.closeDevTools();
  });

  if (contents.getType() === 'webview') {
    // Clear sniffed URLs on navigation to prevent memory leaks
    contents.on('did-navigate', () => {
      sniffedVideoUrls.clear();
    });

    // Intercept window opens — only allow http(s) navigation from window.open,
    // rejecting file://, javascript:, data: etc. that could leak local content.
    contents.setWindowOpenHandler(({ url }) => {
      try {
        const parsed = new URL(url);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          contents.loadURL(url);
        }
      } catch {
        // invalid url: ignore
      }
      return { action: 'deny' };
    });
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
    win = null;
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

app.whenReady().then(() => {
  // Clean up stale per-task cookie files left by a previous crashed/killed
  // session (onComplete never ran). These contain auth cookies like SESSDATA.
  try {
    const userData = app.getPath('userData');
    for (const f of fs.readdirSync(userData)) {
      if (/^site-cookies-.*\.txt$/.test(f)) {
        fs.promises.unlink(path.join(userData, f)).catch(() => {});
      }
    }
  } catch (e) {
    console.warn('Stale cookie cleanup failed:', e);
  }

  // Intercept network requests to sniff video streams (.m3u8, .mp4, etc.)
  session.defaultSession.webRequest.onResponseStarted({ urls: ['<all_urls>'] }, (details) => {
    const url = details.url.toLowerCase();
    if (details.resourceType === 'media' || url.includes('.m3u8') || url.includes('.mp4') || url.includes('.flv')) {
      // Avoid blob/data URLs and internal/private hosts (blind-SSRF guard:
      // sniffed URLs are later fetched by ffmpeg from the privileged main process).
      if (!url.startsWith('blob:') && !url.startsWith('data:') && isPublicHttpUrl(details.url)) {
        sniffedVideoUrls.add(details.url);
      }
    }
  });

  createWindow();
});
