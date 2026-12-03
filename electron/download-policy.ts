import type { Cookie } from 'electron';
import type { PageRef, VideoFormat } from '../src/shared/types';

export function formatSelector(format: Pick<VideoFormat, 'format_id' | 'acodec' | 'vcodec'>) {
  const id = format.format_id;
  if (!id || /[\s,/+[\]()]/.test(id) || format.vcodec === 'none') throw new Error('Invalid video format');
  // A bare id such as "mp4" is also a yt-dlp selector. Match the literal id,
  // including numeric ids as strings; never substitute a different stream.
  const selected = `best*[format_id=${JSON.stringify(id)}][vcodec!=?none]`;
  return format.acodec === 'none' ? `${selected}+bestaudio[ext=m4a]/${selected}+bestaudio/${selected}` : selected;
}

export function cookieTarget(url: string) {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Expected an HTTP(S) video URL');
  return parsed.href;
}

export function serializeCookies(cookies: Cookie[], url: string) {
  const host = new URL(cookieTarget(url)).hostname;
  const lines = cookies.map(c => {
    const domain = c.domain?.replace(/^\./, '') || host;
    const subdomains = c.hostOnly === false && !!c.domain;
    return [subdomains ? '.' + domain : domain, subdomains ? 'TRUE' : 'FALSE',
      c.path || '/', c.secure ? 'TRUE' : 'FALSE',
      c.expirationDate ? Math.floor(c.expirationDate) : 0, c.name, c.value].join('\t');
  });
  return ['# Netscape HTTP Cookie File', '', ...lines, ''].join('\n');
}

export function failureReason(error: unknown) {
  // execFile's message includes the full invocation. Prefer the actual downloader diagnostic.
  const stderr = error instanceof Error && 'stderr' in error ? String(error.stderr || '') : '';
  const detail = stderr || (error instanceof Error ? error.message : String(error));
  if (/certificate.verify.failed|certificate verification|certificate has expired|self.signed certificate|ERR_CERT_/i.test(detail)) {
    return 'TLS certificate verification failed. Check the site certificate or trusted proxy settings.';
  }
  const lines = detail.trim().split(/\r?\n/);
  return (lines.findLast(line => /^ERROR:/i.test(line)) || lines.at(-1) || 'Download failed').replace(/^ERROR:\s*/i, '');
}

export function isCertificateFailure(reason: string) {
  return reason.startsWith('TLS certificate verification failed.');
}

// Ownership is fixed when a request starts, not when its response arrives.
export class PageMedia {
  private pages = new Map<number, { ref: PageRef; media: Set<string> }>();
  private generation = 0;
  navigate(viewId: number, url: string) {
    const ref = { viewId, url, generation: ++this.generation };
    this.pages.set(viewId, { ref, media: new Set() });
    return ref;
  }
  forget(viewId: number) { this.pages.delete(viewId); }
  current(viewId: number, url: string) {
    const page = this.pages.get(viewId);
    return page?.ref.url === url ? page.ref : undefined;
  }
  media(ref?: PageRef) {
    if (!ref) return undefined;
    const page = this.pages.get(ref.viewId);
    return page?.ref.generation === ref.generation && page.ref.url === ref.url ? page.media : undefined;
  }
}

export const metadataArgs = (url: string, cookies: string) => [
  '--ignore-config', '--dump-single-json', '--no-warnings', '--prefer-free-formats',
  '--flat-playlist', '--yes-playlist', '--cookies', cookies, '--', cookieTarget(url),
];

export const downloadArgs = (url: string, cookies: string, selector: string, output: string, ffmpeg: string) => [
  '--ignore-config', '--newline', '--progress', '--format', selector, '--output', output,
  '--merge-output-format', 'mp4', '--no-playlist', '--cookies', cookies,
  '--ffmpeg-location', ffmpeg, '--', cookieTarget(url),
];
