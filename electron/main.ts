import { app, BrowserWindow, ipcMain, shell, dialog, nativeTheme, session } from 'electron';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import ffmpegStatic from 'ffmpeg-static';
console.log('Electron main process starting...');
import path from 'node:path';
import youtubedl from 'youtube-dl-exec';
import { bilibiliInfo, ytInfo } from './metadata';
import { cookieTarget, serializeCookies, formatSelector, failureReason, isCertificateFailure, PageMedia, metadataArgs, downloadArgs } from './download-policy';
import type { PageRef, ExtractedData, VideoInfoResult, VideoInfo, DownloadProgress, AppSettings } from '../src/shared/types';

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
  const p = (youtubedl as typeof youtubedl & { constants: { YOUTUBE_DL_PATH: string } }).constants.YOUTUBE_DL_PATH;
  if (p.includes('app.asar')) {
    return p.replace('app.asar', 'app.asar.unpacked');
  }
  return p;
}

const runFile = promisify(execFile);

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
function isBilibiliUrl(url: string) {
  try { return /(^|\.)bilibili\.com$/i.test(new URL(url).hostname); } catch { return false; }
}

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
    if (isCertificateFailure(failureReason(e))) throw e;
    console.warn('fetchBilibiliPageData failed, will fall back to yt-dlp:', e);
    return { playinfoStr: null, title: '', thumbnail: '', isBilibiliLogin: false };
  }
}

const pageMedia = new PageMedia();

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
    icon: path.join(process.env.VITE_PUBLIC!, 'icon.png'),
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
    const page = pageMedia.current(event.sender.id, url);
    if (page && event.senderFrame === event.sender.mainFrame) win?.webContents.send('show-download-dialog', page);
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

  ipcMain.handle('save-settings', (_event, settings) => {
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

async function writeCookiesToFile(url: string, taskId: string = randomUUID()) {
  const target = cookieTarget(url);
  const cookies = await session.defaultSession.cookies.get({ url: target });
  const file = path.join(app.getPath('userData'), `site-cookies-${taskId}.txt`);
  await fs.promises.writeFile(file, serializeCookies(cookies, target), { mode: 0o600 });
  return file;
}

  const stalePage = { success: false, error: 'The page changed. Analyze the current page again.' } as const;
  ipcMain.handle('get-video-info', async (_event, url: string, data: ExtractedData | null, page?: PageRef) => {
    if (page && (page.url !== url || !pageMedia.media(page))) return stalePage;
    const result = await resolveVideo(url, page ? data : null, page);
    return page && !pageMedia.media(page) ? stalePage : result;
  });

  async function resolveVideo(url: string, extractedData: ExtractedData | null, page?: PageRef): Promise<VideoInfoResult> {
    try {
      cookieTarget(url);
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

      if (isBilibiliUrl(url)) {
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

        const info = playinfoStr && bilibiliInfo(playinfoStr, url, title, thumbnail || undefined, isBilibiliLogin);
        if (info) return { success: true, data: info };
      }

      const cookiePath = await writeCookiesToFile(url);
      try {
        const { stdout } = await runFile(getYtDlpPath(), metadataArgs(url, cookiePath), { maxBuffer: 128 * 1024 * 1024 });
        return { success: true, data: ytInfo(JSON.parse(stdout), url) };
      } finally {
        await fs.promises.unlink(cookiePath).catch(() => {});
      }
    } catch (error) {
      const reason = failureReason(error);
      if (isCertificateFailure(reason)) return { success: false, error: reason };
      const media = pageMedia.media(page);
      const allVideos = media ? [...new Set([...(extractedData?.videos || []), ...media])].filter(isPublicHttpUrl) : [];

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

      return { success: false, error: reason };
    }
  }

  ipcMain.handle('download-video', async (_event, videoInfo: VideoInfo, formatId: string, requestedId?: string) => {
    try {
      const url = videoInfo.webpage_url || videoInfo.url || 'unknown';
      console.log(`Downloading ${url} with format ${formatId}`);

      if (requestedId !== undefined && (typeof requestedId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestedId))) throw new Error('Invalid task id');
      const taskId = requestedId ?? randomUUID();
      const selected = videoInfo.formats?.find(f => f.format_id === formatId);
      if (!selected) throw new Error('Selected video format is no longer available');
      const direct = formatId.startsWith('bilibili-') || formatId.startsWith('generic-video-');
      if (direct && !selected.url) throw new Error('Missing direct video URL');
      const selector = direct ? '' : formatSelector(selected);
      const cookiePath = direct ? undefined : await writeCookiesToFile(url, taskId);
      const removeCookie = () => { if (cookiePath) void fs.promises.unlink(cookiePath).catch(() => {}); };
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
        removeCookie();
      };

      const executeDownload = () => {
        // Guard against a cancel that landed between queueing and start.
        if (queueItem.cancelled) {
          activeDownloads--;
          cancelledTaskIds.delete(taskId);
          reservedPaths.delete(finalPath);
          removeCookie();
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
          removeCookie();
          processDownloadQueue();
        };

        // Finalize on process close. A user-initiated cancel suppresses the
        // spurious error status (the cancel handler already sent 'cancelled').
        const finalize = (code: number | null, error = 'Download failed') => {
          if (cancelledTaskIds.has(taskId)) {
            cancelledTaskIds.delete(taskId);
          } else if (code === 0) {
            sendProgress({ id: taskId, status: 'completed', progress: 100, eta: 'Finished' });
          } else {
            sendProgress({ id: taskId, status: 'error', error, eta: 'Failed' });
          }
          onComplete();
        };

        // Bilibili DASH or generic direct-URL download via ffmpeg.
        // The format_id prefix is the source of truth; the old
        // `url.includes('bilibili.com/video/')` check broke bangumi episodes
        // whose URL is /bangumi/play/epXXX.
        if (direct) {
          const videoUrl = selected.url;
          const audioUrl = selected.audioUrl;
          // Reject non-public URLs (internal IPs / cloud metadata) before
          // ffmpeg fetches them from the privileged main process — SSRF
          // guard applied consistently with the sniffed/generic paths.
          if (!isPublicHttpUrl(videoUrl) || (audioUrl && !isPublicHttpUrl(audioUrl))) {
            console.error('Blocked non-public download URL:', videoUrl);
            sendProgress({ id: taskId, status: 'error', error: 'Blocked non-public URL' });
            onComplete();
            return;
          }
          console.log('Downloading via ffmpeg directly:', finalPath);

          const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
          const headers = isBilibiliUrl(url)
            ? `Referer: https://www.bilibili.com\r\nUser-Agent: ${ua}\r\n`
            : `Referer: ${url}\r\nUser-Agent: ${ua}\r\n`;

          const inputArgs = (source: string) => [
            ...(source.startsWith('https:') ? ['-tls_verify', '1'] : []), '-headers', headers, '-i', source,
          ];
          const args = ['-y', ...inputArgs(videoUrl)];
          if (audioUrl) {
            args.push(...inputArgs(audioUrl));
          }
          args.push('-c', 'copy', finalPath);

          const ffmpegProcess = spawn(getFFmpegPath(), args);
          activeCancellers.set(taskId, () => ffmpegProcess.kill());

          // 'error' fires on ENOENT/binary-missing; without a listener Node
          // treats it as an uncaught exception and crashes the main process.
          // Guard against double-finalize since 'close' may also fire.
          let ffmpegFinalized = false;
          let ffmpegError = '';
          const safeFinalize = (code: number | null) => {
            if (ffmpegFinalized) return;
            ffmpegFinalized = true;
            finalize(code, failureReason(ffmpegError || 'Media download failed'));
          };
          ffmpegProcess.on('error', (err) => {
            ffmpegError = err.message;
            safeFinalize(-1);
          });

          // duration 0/unknown is legitimate (generic direct links) — must
          // NOT fall back to 1s or progress saturates at 100% instantly.
          const durationSeconds = (videoInfo.duration && videoInfo.duration > 0) ? videoInfo.duration : 0;

          ffmpegProcess.stderr.on('data', (data) => {
            if (cancelledTaskIds.has(taskId)) return; // cancel won: don't clobber status
            const str = data.toString();
            ffmpegError = (ffmpegError + str).slice(-4096);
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

        // yt-dlp path. Progress lines ([download] X%) arrive on stdout (verified
        // against the bundled yt-dlp.exe — they do NOT go to stderr here).
        const ytDlpProcess = spawn(getYtDlpPath(), downloadArgs(url, cookiePath!, selector, finalPath, getFFmpegPath()));
        activeCancellers.set(taskId, () => ytDlpProcess.kill());
        let ytError = '';
        ytDlpProcess.stderr.on('data', chunk => { ytError = (ytError + chunk).slice(-4096); });
        ytDlpProcess.on('error', err => { ytError = err.message; });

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

        ytDlpProcess.on('close', (code: number | null) => finalize(code, failureReason(ytError.trim() || 'Download failed')));
      };

      queueItem.run = executeDownload;
      downloadQueue.push(queueItem);
      processDownloadQueue();

      return { success: true, taskId };
    } catch (error) {
      console.error('Download setup error:', error);
      return { success: false, error: failureReason(error) };
    }
  });

  // Cancel a running (kill the process) or queued (mark) download. The renderer
  // associates the taskId with the original videoInfo/formatId for retry.
  ipcMain.handle('cancel-download', (_event, taskId: string) => {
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

  ipcMain.on('open-file', (_event, filePath) => {
    // Basic validation: showItemInFolder doesn't execute files, but reject
    // non-string/empty paths to keep the surface tight and consistent with
    // open-downloads-folder.
    if (typeof filePath !== 'string' || !filePath.trim()) return;
    shell.showItemInFolder(filePath);
  });

app.on('web-contents-created', (_event, contents) => {
  // Force disable DevTools from opening
  contents.on('devtools-opened', () => {
    contents.closeDevTools();
  });

  if (contents.getType() === 'webview') {
    const viewId = contents.id;
    contents.on('did-navigate', (_event, url) => pageMedia.navigate(viewId, url));
    contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (isMainFrame) pageMedia.navigate(viewId, url);
    });
    contents.once('destroyed', () => pageMedia.forget(viewId));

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

  const requests = new Map<number, PageRef>();
  const net = session.defaultSession.webRequest;
  net.onBeforeRequest((details, done) => {
    const url = details.frame?.top?.url;
    const ref = url && details.webContentsId !== undefined && pageMedia.current(details.webContentsId, url);
    if (ref && !requests.has(details.id)) requests.set(details.id, ref);
    done({});
  });
  net.onResponseStarted(details => {
    const ref = requests.get(details.id);
    if ((details.resourceType === 'media' || /\.(?:m3u8|mp4|flv)\b/i.test(details.url)) && isPublicHttpUrl(details.url)) {
      pageMedia.media(ref)?.add(details.url);
    }
  });
  net.onCompleted(details => { requests.delete(details.id); });
  net.onErrorOccurred(details => { requests.delete(details.id); });

  createWindow();
});
