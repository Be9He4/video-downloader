import type { VideoFormat, VideoInfo, VideoEpisode } from '../src/shared/types';

function record(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null ? v as Record<string, unknown> : {};
}
const str = (v: unknown) => typeof v === 'string' ? v : '';
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const seconds = (n: number) => `${Math.floor(n / 60)}:${String(Math.floor(n % 60)).padStart(2, '0')}`;

export function bilibiliInfo(json: string, url: string, title?: string, thumbnail?: string, login?: boolean): VideoInfo | undefined {
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { return; }
  const data = record(record(raw).data), dash = record(data.dash);
  const audio = list(dash.audio).map(record).filter(a => str(a.baseUrl))
    .sort((a, b) => Number(b.bandwidth) - Number(a.bandwidth))[0];
  const audioUrl = str(audio?.baseUrl);
  const formats = list(dash.video).map(record).filter(v => str(v.baseUrl)).map(v => {
    const codec = str(v.codecs);
    const name = codec.startsWith('hev') ? 'HEVC (H.265)' : codec.startsWith('av01') ? 'AV1' : 'AVC (H.264)';
    const [num, den = 1] = String(v.frameRate || 30).split('/').map(Number);
    const fps = num / den || 30;
    return {
      format_id: `bilibili-${v.id}-${codec}`, ext: 'mp4', vcodec: name,
      acodec: audioUrl ? 'mp4a' : 'none', resolution: `${v.width}x${v.height}`,
      format_note: `${v.height}p${fps >= 59 ? ' '+Math.round(fps)+'FPS' : ''} / ${name}`,
      url: str(v.baseUrl), fps, audioUrl,
    };
  });
  if (!formats.length) return;
  const duration = Math.floor(Number(data.timelength) / 1000 || Number(dash.duration) || 0);
  return { id: 'bilibili-video', webpage_url: url, title: (title || 'Bilibili Video').replace('_哔哩哔哩_bilibili','').trim(),
    thumbnail, duration, duration_string: seconds(duration), extractor_key: 'Bilibili', isBilibiliLogin: login, formats };
}

export function ytInfo(raw: unknown, url: string): VideoInfo {
  const info = record(raw);
  if (info._type === 'playlist' && Array.isArray(info.entries)) {
    const episodes: VideoEpisode[] = info.entries.map(record).map(e => ({
      id: String(e.id), title: str(e.title) || String(e.id), url: str(e.webpage_url) || str(e.url),
    }));
    return { isPlaylist: true, title: str(info.title) || 'Playlist', episodes };
  }
  const formats: VideoFormat[] = list(info.formats).map(record)
    .filter(f => typeof f.format_id === 'string' && f.vcodec !== 'none').map(f => {
      const codec = str(f.vcodec) || 'Unknown';
      const name = codec.startsWith('avc') ? 'AVC (H.264)' : /^(hev|h265)/.test(codec) ? 'HEVC (H.265)' :
        /^(av01|vp9)/.test(codec) ? codec.split('.')[0].toUpperCase() : codec;
      return {
        format_id: str(f.format_id), ext: str(f.ext) || 'mp4', vcodec: name, acodec: str(f.acodec) || 'none',
        resolution: str(f.resolution) || (f.width ? `${f.width}x${f.height}` : 'Unknown'),
        format_note: `${f.format_note || (f.height || '?')+'p'}${f.fps ? ' '+f.fps+'FPS' : ''} / ${name}`,
        fps: Number(f.fps) || 30, url: str(f.url),
      };
    }).reverse();
  if (!formats.length) throw new Error('No video formats found');
  const duration = Number(info.duration) || 0;
  return { id: str(info.id), title: str(info.title) || 'Video', thumbnail: str(info.thumbnail),
    webpage_url: str(info.webpage_url) || url, duration, duration_string: str(info.duration_string) || seconds(duration),
    extractor_key: str(info.extractor_key) || 'Generic', formats };
}
