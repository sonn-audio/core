import path from 'node:path';
import { decodeAudiopath } from '@/domain/zones/audiopath';
import { resolveDataDir } from '@/shared/utils/file';
import { resolveAlertFile } from '@/shared/paths';
import type { PlaybackSource } from '@/ports/EngineTypes';
import { createLogger } from '@/shared/logging/logger';
import { buildProxyUrl } from '@/shared/urlProxy';

const musicRoot = path.resolve(resolveDataDir('music'));
const log = createLogger('Audio', 'SourceResolver');

export function resolvePlaybackSource(audiopath: string): PlaybackSource | null {
  const decoded = decodeAudiopath(audiopath);
  if (!decoded) {
    log.debug('decodeAudiopath failed; no playback source resolved', { audiopath });
    return null;
  }

  if (decoded.startsWith('library://')) {
    const relative = decoded.slice('library://'.length);
    const normalized = normalizeLibraryPath(relative);
    if (!normalized) {
      log.warn('failed to normalize library path', { audiopath: decoded });
      return null;
    }
    return { kind: 'file', path: normalized };
  }

  if (decoded.startsWith('alerts://')) {
    const relativePath = stripQuery(decoded.slice('alerts://'.length));
    const normalized = normalizeAlertsPath(relativePath);
    if (!normalized) {
      log.warn('failed to normalize alerts path', { audiopath: decoded });
      return null;
    }
    return { kind: 'file', path: normalized };
  }

  if (decoded.startsWith('alerts-loop://')) {
    const relativePath = stripQuery(decoded.slice('alerts-loop://'.length));
    const normalized = normalizeAlertsPath(relativePath);
    if (!normalized) {
      log.warn('failed to normalize alerts loop path', { audiopath: decoded });
      return null;
    }
    return { kind: 'file', path: normalized, loop: true };
  }

  if (decoded.startsWith('http://') || decoded.startsWith('https://')) {
    const proxied = buildProxyUrl(decoded);
    return { kind: 'url', url: proxied ?? decoded };
  }

  // Anything else (e.g. provider-specific URIs such as spotify:track:abc) is output-only.
  log.debug('no direct playback source resolved (output-only)', { audiopath: decoded });
  return null;
}

function stripQuery(input: string): string {
  const i = input.indexOf('?');
  return i === -1 ? input : input.slice(0, i);
}

function normalizeLibraryPath(input: string): string | null {
  if (!input) {
    return null;
  }

  const safeSegments = input
    .split('/')
    .filter(Boolean)
    .map((segment) => safeDecode(segment))
    .filter((segment) => segment && segment !== '.' && segment !== '..');

  if (!safeSegments.length) {
    return null;
  }

  const candidate = path.resolve(musicRoot, ...safeSegments);
  if (!candidate.startsWith(musicRoot)) {
    return null;
  }
  return candidate;
}

function normalizeAlertsPath(input: string): string | null {
  if (!input) {
    return null;
  }
  const safeSegments = input
    .split('/')
    .filter(Boolean)
    .map((segment) => safeDecode(segment))
    .filter((segment) => segment && segment !== '.' && segment !== '..');

  if (!safeSegments.length) {
    return null;
  }

  return resolveAlertFile(safeSegments);
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
