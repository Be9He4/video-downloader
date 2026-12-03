import { pickBestFormat, type VideoEpisode, type ElectronAPI, type DownloadProgress } from './shared/types.ts';

export class AnalysisIntent {
  private generation = 0;
  begin() { const id = ++this.generation; return () => id === this.generation; }
  cancel() { this.generation++; }
}

type RowWriter = (row: DownloadProgress, previousId?: string) => void;

// The same id follows an episode from resolution through main-process progress.
// A retry uses a fresh id so a late event cannot affect the new attempt.
export class EpisodeQueue {
  private entries = new Map<string, VideoEpisode>();
  private pending: (() => Promise<void>)[] = [];
  private active = 0;

  forget(id: string) { this.entries.delete(id); }
  retry(id: string, api: ElectronAPI, write: RowWriter) {
    const ep = this.entries.get(id);
    if (!ep) return false;
    this.forget(id);
    this.submit(ep, api, write, id);
    return true;
  }

  submit(ep: VideoEpisode, api: ElectronAPI, write: RowWriter, previousId?: string) {
    const id = crypto.randomUUID();
    this.entries.set(id, ep);
    const row = { id, title: ep.title, progress: 0 };
    write({ ...row, status: 'resolving' }, previousId);
    this.pending.push(async () => {
      try {
        const result = await api.getVideoInfo(ep.url, null);
        if (!result.success) throw new Error(result.error);
        const best = pickBestFormat(result.data.formats);
        if (!best) throw new Error('No video formats found');
        const task = await api.downloadVideo({ ...result.data, title: ep.title || result.data.title }, best.format_id, id);
        if (!task.success || task.taskId !== id) throw new Error(task.error || 'Could not queue download');
      } catch (e) {
        write({ ...row, status: 'error', error: e instanceof Error ? e.message : String(e) });
      }
    });
    this.drain();
  }

  private drain() {
    while (this.active < 4 && this.pending.length) {
      this.active++;
      void this.pending.shift()!().finally(() => { this.active--; this.drain(); });
    }
  }
}
