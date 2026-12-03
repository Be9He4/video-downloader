// Shared type contracts between the Electron main process and the React renderer.
// Keeping these in one place is the contract for the format/videoInfo shapes that
// are produced by electron/main.ts and consumed by src/App.tsx.

export interface VideoFormat {
  format_id: string;
  ext: string;
  vcodec: string;
  acodec: string;
  resolution: string;
  format_note: string;
  fps: number;
  url: string;
  /** Best-effort muxed audio URL (Bilibili DASH). Absent => video-only download. */
  audioUrl?: string;
}

export interface VideoEpisode {
  id: string;
  title: string;
  url: string;
}

export interface VideoInfo {
  id?: string;
  webpage_url?: string;
  url?: string;
  title: string;
  thumbnail?: string;
  duration?: number;
  duration_string?: string;
  extractor_key?: string;
  isBilibiliLogin?: boolean;
  formats?: VideoFormat[];
  isPlaylist?: boolean;
  episodes?: VideoEpisode[];
}

export type DownloadStatus =
  | 'resolving'
  | 'queued'
  | 'downloading'
  | 'merging'
  | 'completed'
  | 'error'
  | 'cancelled';

export interface DownloadProgress {
  id: string;
  title?: string;
  status: DownloadStatus;
  progress: number;
  speed?: string;
  eta?: string;
  error?: string;
  thumbnail?: string;
  filePath?: string;
}

export interface AppSettings {
  downloadDirectory: string;
  autoDownloadHighestQuality: boolean;
}

export interface DownloadVideoResult {
  success: boolean;
  taskId?: string;
  error?: string;
}

/** Data scraped from the page DOM via webview.executeJavaScript (Bilibili-aware). */
export interface ExtractedData {
  isBilibiliLogin?: boolean;
  playinfoStr?: string | null;
  episodes?: VideoEpisode[] | null;
  thumbnail?: string | null;
  videos?: string[];
  title?: string;
}

export type VideoInfoResult = { success: true; data: VideoInfo } | { success: false; error: string };
export interface PageRef { viewId: number; url: string; generation: number }

/** The shape of window.electronAPI exposed by electron/preload.ts. */
export interface ElectronAPI {
  onShowDownloadDialog: (callback: (page: PageRef) => void) => () => void;
  getVideoInfo: (url: string, extractedData: ExtractedData | null, page?: PageRef) => Promise<VideoInfoResult>;
  getInjectPath: () => string;
  downloadVideo: (videoInfo: VideoInfo, formatId: string, taskId?: string) => Promise<DownloadVideoResult>;
  cancelDownload: (taskId: string) => Promise<boolean>;
  openDownloadsFolder: () => void;
  openFile: (filePath: string) => void;
  onDownloadProgress: (callback: (data: DownloadProgress) => void) => () => void;
  getSettings: () => Promise<AppSettings>;
  saveSettings: (settings: AppSettings) => Promise<boolean>;
  selectDirectory: () => Promise<string | null>;
}

/** Minimal <webview> element surface used by the renderer. */
export interface WebviewElement extends HTMLElement {
  goBack(): void;
  goForward(): void;
  reload(): void;
  loadURL(url: string): void;
  executeJavaScript(code: string): Promise<ExtractedData>;
}

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}

/** Pick the highest-resolution video format from a list (filters audio-only). */
export function pickBestFormat(formats: VideoFormat[] = []): VideoFormat | undefined {
  return [...formats]
    .filter((f) => f.vcodec !== 'none' && f.resolution !== 'audio only')
    .sort(
      (a, b) =>
        (parseInt(b.resolution.split('x')[1]) || 0) -
        (parseInt(a.resolution.split('x')[1]) || 0),
    )[0];
}
