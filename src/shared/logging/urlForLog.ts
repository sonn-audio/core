/**
 * A URL as it may go into a log: where it points, without the query string or anything after it.
 * A query can carry a key or a signature, and the path alone already says which image or stream
 * it was.
 */
export function urlForLog(url: string | null | undefined): string {
  const raw = url?.trim() ?? '';
  if (!raw) {
    return '';
  }
  if (/^data:/i.test(raw)) {
    return 'data:…';
  }
  try {
    const parsed = new URL(raw);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return raw.split(/[?#]/)[0] ?? '';
  }
}
