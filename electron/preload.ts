import { ipcRenderer, contextBridge } from 'electron';
import type {
  PageRef,
  VideoInfo,
  DownloadProgress,
  AppSettings,
  DownloadVideoResult,
  VideoInfoResult,
  ExtractedData,
} from '../src/shared/types';

// Expose protected methods that allow the renderer process to use ipcRenderer
// without exposing the entire object. Browser navigation is driven directly
// through the <webview> ref in React, so no navigation IPC is exposed here
// (the previous navigate/goBack/goForward/reload handlers had no main-side
// counterpart and were dead code).
contextBridge.exposeInMainWorld('electronAPI', {
  onShowDownloadDialog: (callback: (page: PageRef) => void) => {
    const listener = (_event: unknown, page: PageRef) => callback(page);
    ipcRenderer.on('show-download-dialog', listener);
    return () => ipcRenderer.removeListener('show-download-dialog', listener);
  },
  getVideoInfo: (url: string, extractedData: ExtractedData | null, page?: PageRef) =>
    ipcRenderer.invoke('get-video-info', url, extractedData, page) as Promise<VideoInfoResult>,
  getInjectPath: () => ipcRenderer.sendSync('get-inject-path-sync') as string,
  downloadVideo: (videoInfo: VideoInfo, formatId: string, taskId?: string) =>
    ipcRenderer.invoke('download-video', videoInfo, formatId, taskId) as Promise<DownloadVideoResult>,
  cancelDownload: (taskId: string) =>
    ipcRenderer.invoke('cancel-download', taskId) as Promise<boolean>,
  openDownloadsFolder: () => ipcRenderer.send('open-downloads-folder'),
  openFile: (filePath: string) => ipcRenderer.send('open-file', filePath),
  onDownloadProgress: (callback: (data: DownloadProgress) => void) => {
    const listener = (_event: unknown, data: DownloadProgress) => callback(data);
    ipcRenderer.on('download-progress', listener);
    return () => ipcRenderer.removeListener('download-progress', listener);
  },
  getSettings: () => ipcRenderer.invoke('get-settings') as Promise<AppSettings>,
  saveSettings: (settings: AppSettings) =>
    ipcRenderer.invoke('save-settings', settings) as Promise<boolean>,
  selectDirectory: () => ipcRenderer.invoke('select-directory') as Promise<string | null>,
});
