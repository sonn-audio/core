/**
 * Decodes a base64 segment that may contain URL-safe characters.
 */
export function decodeBase64Segment(segment: string): string {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded =
    normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, 'base64').toString('utf-8');
}

/**
 * Parses a JSON string and returns null if parsing fails.
 */
export function safeJsonParse<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** How much of the text is shown on either side of the place where the JSON breaks. */
const EXCERPT_REACH = 60;

/**
 * The text around the place where `raw` stops being JSON, or null when the parser's `reason`
 * names no place. For the log, so uuids, serials and passwords are masked. That happens on the
 * whole text, before the cut: a value the excerpt starts in would no longer be recognized. Every
 * mask is as long as what it hides, so the parser's position still points at the right character.
 */
export function excerptAtJsonError(raw: string, reason: string | null): string | null {
  const position = /at position (\d+)/.exec(reason ?? '')?.[1];
  const at = position ? Number(position) : /Unexpected end/.test(reason ?? '') ? raw.length : null;
  if (at === null) {
    return null;
  }
  const stars = (value: string): string => '*'.repeat(value.length);
  const masked = raw
    .replace(
      /("[^"]*(?:hash|pass|pwd|token|secret|key)[^"]*"\s*:\s*")([^"]*)/gi,
      (_match, name: string, value: string) => name + stars(value),
    )
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-(?:[0-9a-f]{4}-)?[0-9a-f]{12,16}/gi, stars)
    .replace(/(?<![0-9a-z])(?:[0-9a-f]{2}[:-]?){5}[0-9a-f]{2}(?![0-9a-z])/gi, stars);
  return masked.slice(Math.max(0, at - EXCERPT_REACH), at + EXCERPT_REACH);
}
