# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

"All Down" (`com.antigravity.videodownloader`) is an Electron desktop app that bundles a web browser and a video downloader. The user browses any site in an embedded `<webview>`; a floating download button is injected into every page, and clicking it resolves available video streams (via Bilibili's playinfo JSON, yt-dlp, or DOM/network sniffing) then downloads with ffmpeg or yt-dlp.

The `README.md` is the **stock Vite+TS template** and does not describe this app — ignore it.

## Commands

```bash
npm run dev        # Vite dev server + Electron. Renderer HMR; preload reloads on change.
npm run build      # tsc -b (typecheck) && vite build -> dist/ (renderer) + dist-electron/ (main.js/preload.js/inject.js)
npm run lint       # ESLint (eslint.config.js, flat config, no type-aware rules)
npm run preview    # Vite preview of built renderer only (no Electron)
npm run package    # Full release: build -> bytenode-compile main.js -> electron-builder --win --x64 portable -> release/
node scripts/test_ytdlp.js   # Manual smoke test that yt-dlp can fetch a YouTube video's JSON
```

There is **no test framework**. `scripts/test.js` is a dead stub ("I cannot run ipcRenderer in a separate script") and `scripts/test_ytdlp.js` is a manual node script. Don't add a test runner unless asked.

## Build pipeline quirks (read before touching packaging)

`npm run package` does three stages; the middle one is non-obvious:

1. `vite build` emits `dist-electron/main.js`, `preload.js`, `inject.js` (see `vite.config.ts` — three Electron entries, `youtube-dl-exec` is `external` so it's `require`d at runtime, not bundled).
2. `npx electron scripts/compile.js` runs **bytenode**: compiles only `main.js` → `main.jsc` (V8 bytecode) and overwrites `main.js` with a thin `require('bytenode'); require('./main.jsc')` stub. This is intentional obfuscation of the core engine. **Only `main.js` is compiled** — `preload.js` and `inject.js` must stay plain JS because they run in sandboxed renderer/webview contexts where `require('bytenode')` fails. If you add a new entry, decide deliberately whether it can be bytenode-compiled.
3. `electron-builder` packs into `release/` as a Windows portable exe. Native binaries (`ffmpeg-static`, `youtube-dl-exec`'s yt-dlp) must be unpacked from `app.asar` — `getFFmpegPath()`/`getYtDlpPath()` in `electron/main.ts` rewrite `app.asar` → `app.asar.unpacked` (prod) and `dist-electron` → `node_modules/ffmpeg-static` (dev). Any path change must keep both branches working.

## Architecture

### Three Electron entry points

| Entry | Output | Role |
|---|---|---|
| `electron/main.ts` | `dist-electron/main.js` | Main process: `BrowserWindow`, all `ipcMain` handlers, the download engine, settings persistence, network sniffer. The "core engine" that gets bytenode-compiled. |
| `electron/preload.ts` | `dist-electron/preload.js` | `contextBridge` exposing `window.electronAPI` to the renderer. contextIsolation on, nodeIntegration off. |
| `electron/inject.ts` | `dist-electron/inject.js` | Loaded as the **webview preload** into every browsed page. Injects the floating download button and sends `trigger-download-menu` on click. Runs a 2s `setInterval` to re-inject (some sites like Bilibili wipe the body after load). |

### Renderer (`src/`)

Single-file React 19 app in `src/App.tsx` (no routing, no state library, no component split). It renders a browser chrome (back/forward/reload + URL bar), a `<webview>` filling the rest, and three overlays: Downloads manager, Settings, and the Download Quality dialog. `src/main.tsx` just mounts it. Styling is Tailwind v4 via `@tailwindcss/postcss`; custom animations (`animate-slide-up-fade`, `animate-gradient-x`) and the scrollbar are hand-defined in `src/index.css` — they're referenced by class name in JSX, so don't delete them.

### Download flow (the core data path)

1. User clicks the injected floating button → `inject.ts` sends `trigger-download-menu` with `window.location.href` → main forwards `show-download-dialog` to renderer.
2. Renderer's `onShowDownloadDialog` runs `webview.executeJavaScript(...)` to scrape the page DOM, returning `extractedData`. This scraper has **Bilibili-specific branches**: reads `window.__playinfo__` (DASH stream manifest) and `window.__INITIAL_STATE__` (multi-P / Bangumi / UGC-season episode lists), and checks `document.cookie` for `SESSDATA` to detect login.
3. Renderer calls `electronAPI.getVideoInfo(url, extractedData)`. The `get-video-info` handler in main resolves formats via a **priority chain** — keep this order intact:
   1. DOM-extracted playlist (multiple episodes) → returns `isPlaylist`.
   2. **Bilibili direct**: parses `playinfo.data.dash` into video+audio format objects (`format_id` prefixed `bilibili-...`). Bypasses yt-dlp entirely.
   3. **yt-dlp fallback**: exports session cookies to Netscape format (`writeCookiesToFile`) and runs `dumpSingleJson`. Normalizes formats and reverses so highest quality is first.
   4. **Generic DOM/sniffed fallback**: if yt-dlp throws, uses `sniffedVideoUrls` (a `Set` populated by `session.defaultSession.webRequest.onResponseStarted` matching `.m3u8/.mp4/.flv` or `media` resource type) plus any DOM `<video>` srcs.
4. `download-video` handler queues the task (`MAX_CONCURRENT_DOWNLOADS = 8`, FIFO queue in `downloadQueue`) and picks an execution path by `format_id` prefix:
   - `bilibili-` / `generic-video-` → **ffmpeg direct**: spawns `ffmpeg -headers ... -i <video> [-i <audio>] -c copy`, parses `time=`/`speed=` from stderr for progress. Sends `Referer: https://www.bilibili.com` for Bilibili.
   - otherwise → **yt-dlp**: `customYoutubedl.exec` with `format: <id>+bestaudio/best`, `mergeOutputFormat: 'mp4'`, parses `[download] X%` from stdout.
5. Progress flows back as `download-progress` IPC events keyed by a generated `taskId`; the renderer merges them into its `downloads` array. Statuses: `queued` → `downloading` → `merging` → `completed` / `error`.

### Settings & cookies

- Settings live in `userData/settings.json` (`downloadDirectory`, `autoDownloadHighestQuality`), read/written via `get-settings`/`save-settings` handlers.
- `writeCookiesToFile(targetUrl)` exports the Electron session's cookies for the target domain to `userData/site-cookies.txt` in Netscape format and passes the path to yt-dlp. This is how a logged-in Bilibili session (browsed inside the app's webview) unlocks 1080p. The renderer surfaces a "请在内置浏览器登录 Bilibili 以解锁 1080p" warning when `isBilibiliLogin === false`.

## Gotchas

- **Dead IPC channels in `preload.ts`**: `navigate`, `goBack`, `goForward`, `reload`, `setBrowserViewVisible`, `set-downloads-menu-open` are exposed on `electronAPI` but have **no `ipcMain` handlers** in `main.ts`. Navigation is driven directly through the `webviewRef` in React. Don't assume these do anything unless you wire them up.
- **CSP is stripped**: `onHeadersReceived` deletes `Content-Security-Policy` so the injected button's inline styles survive. If you add a real CSP, the injected UI breaks.
- **TLS is loosened**: `ignore-certificate-errors` + `disable-features=PostQuantumKeyAgreement` (the latter avoids `ERR_CONNECTION_CLOSED` (-100) behind some local proxies/firewalls). User agent is also masked to a stock Chrome 120 string to avoid site blocking.
- **DevTools disabled** (`webPreferences.devTools: false`, auto-closed on `devtools-opened`). Use `npm run dev` + the Vite dev server for debugging the renderer; for the main process, temporarily re-enable DevTools or add `console.log`.
- **`empty-cookies.txt`** at repo root is a placeholder cookies file for the manual `test_ytdlp.js` script (the real cookie file is generated at runtime under `userData/`).
