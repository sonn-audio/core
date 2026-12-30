import type { QueueItem, ZoneContext } from '@/application/zones/internal/zoneTypes';
import { AudioEventType, AudioType, FileType } from '@/domain/zones/enums';
import { decodeAudiopath, detectServiceFromAudiopath, encodeAudiopath, isBridgeQueueService } from '@/domain/zones/audiopath';
import { RADIO_PARADISE_LABELS as RADIO_PARADISE_ID_LABELS, RADIO_PARADISE_PATH_LABELS } from '@/domain/radioparadise/stations';
import { getMusicAssistantUserId, namesMusicAssistantServer } from '@/application/zones/internal/musicAssistantProvider';
import type { ContentPort } from '@/ports/ContentPort';
import type { ConfigPort } from '@/ports/ConfigPort';

export type ZoneAudioHelpers = {
  isSpotifyAudiopath: (audiopath: string | null | undefined) => boolean;
  /** Which streaming service owns this audiopath — `applemusic`, `ytmusic`, … — or null. */
  providerForAudiopath: (audiopath: string | null | undefined) => string | null;
  isMusicAssistantAudiopath: (audiopath: string | null | undefined) => boolean;
  resolveBridgeProvider: (rawAudiopath: string | undefined | null) => string | null;
  getInputAudioType: (ctx: ZoneContext, audiopathOverride?: string) => number | null;
  getStateAudiotype: (ctx: ZoneContext, item?: QueueItem | null) => number | null;
  getStateFileType: () => number;
  isRadioAudiopath: (audiopath: string | undefined, audiotype?: number | null) => boolean;
  isLineInAudiopath: (audiopath: string | undefined) => boolean;
  parseLineInInputId: (audiopath: string | undefined) => string | null;
  toRadioAudiopath: (audiopath: string | undefined) => string;
  resolveAlertEventType: (type: string) => AudioEventType;
  deriveRadioStationLabel: (audiopath: string | undefined) => string | undefined;
  isLikelyHostLabel: (value: string) => boolean;
  resolveSourceName: (
    audiotype: number | null | undefined,
    ctx: ZoneContext,
    current?: QueueItem | null,
  ) => string | undefined;
};

export function createZoneAudioHelpers(
  contentPort: ContentPort,
  configPort: ConfigPort,
): ZoneAudioHelpers {
  return {
    isSpotifyAudiopath: (audiopath) => isSpotifyAudiopath(audiopath, contentPort),
    providerForAudiopath: (audiopath) => contentPort.providerForAudiopath(audiopath),
    isMusicAssistantAudiopath,
    resolveBridgeProvider: (rawAudiopath) => resolveBridgeProvider(rawAudiopath, configPort),
    getInputAudioType,
    getStateAudiotype,
    getStateFileType,
    isRadioAudiopath,
    isLineInAudiopath,
    parseLineInInputId,
    toRadioAudiopath,
    resolveAlertEventType,
    deriveRadioStationLabel,
    isLikelyHostLabel,
    resolveSourceName,
  };
}

export function isSpotifyAudiopath(
  audiopath: string | null | undefined,
  contentPort: ContentPort,
): boolean {
  if (!audiopath) {
    return false;
  }
  const decoded = decodeAudiopath(audiopath) || audiopath;
  const lower = decoded.toLowerCase();
  if (lower.includes('musicassistant')) {
    return false;
  }
  // Another service owning the path is what disqualifies it, whichever service that is.
  if (contentPort.providerForAudiopath(decoded)) {
    return false;
  }
  return lower.includes('spotify:') || lower.startsWith('spotify@');
}

export function isMusicAssistantAudiopath(audiopath: string | null | undefined): boolean {
  const matches = (value: string | null | undefined): boolean => {
    if (!value) {
      return false;
    }
    const lower = value.toLowerCase();
    if (lower.startsWith('musicassistant://') || lower.startsWith('musicassistant:') || lower.startsWith('musicassistant@')) {
      return true;
    }
    return namesMusicAssistantServer(lower) || lower.includes('musicassistant');
  };

  if (matches(audiopath)) {
    return true;
  }

  const decoded = decodeAudiopath(audiopath ?? '');
  return matches(decoded || audiopath || '');
}

/** Resolve a bridge provider from an audiopath like spotify@bridge-<provider>-xyz:... */
export function resolveBridgeProvider(
  rawAudiopath: string | undefined | null,
  configPort: ConfigPort,
): string | null {
  const raw = (rawAudiopath || '').toLowerCase();
  const match = /^spotify@([^:]+):/.exec(raw);
  const bridgeId = match?.[1] ?? null;
  if (!bridgeId) {
    return null;
  }
  // First, try exact bridge lookup from config.
  try {
    const cfg = configPort.getConfig();
    const bridges = cfg?.content?.streamingServices ?? [];
    const bridge = bridges.find((b: any) => String(b?.id ?? '').toLowerCase() === bridgeId);
    const provider = String(bridge?.provider ?? '').trim().toLowerCase();
    if (provider) {
      return provider;
    }
  } catch {
    /* ignore */
  }
  // Fallback: derive provider from id pattern bridge-<provider>-...
  const inferred = /^bridge-([a-z0-9]+)-/.exec(bridgeId)?.[1];
  return inferred || null;
}

export function getInputAudioType(ctx: ZoneContext, audiopathOverride?: string): number | null {
  const current = ctx.queueController.current();
  const audiopath = audiopathOverride ?? current?.audiopath ?? ctx.state.audiopath ?? '';
  const lowerAudiopath = audiopath.toLowerCase();
  // Detect the real streaming service regardless of audiopath shape: the core is
  // now service-native (`applemusic:track:...`) but legacy Loxone-boundary and
  // stored favourites still carry `spotify@bridge-...`. detectServiceFromAudiopath
  // resolves both. All bridged streaming services report the internal
  // AudioType.Spotify (5); resolveDisplayAudiotype then flips 5→Playlist(2) for
  // non-spotify queue authorities, keeping the emitted audiotype bit-identical.
  const detectedService = detectServiceFromAudiopath(audiopath);
  const isBridgedStreamingService = isBridgeQueueService(detectedService);
  // Prefer the active input mode when available, otherwise fall back to URI heuristics.
  if (ctx.inputMode === 'airplay' || audiopath.startsWith('airplay://')) {
    return 4;
  }
  if (ctx.inputMode === 'linein' || audiopath.startsWith('linein://')) {
    return 3;
  }
  if (
    ctx.inputMode === 'musicassistant' ||
    detectedService === 'musicassistant' ||
    lowerAudiopath.startsWith('musicassistant://') ||
    lowerAudiopath.startsWith('musicassistant:') ||
    namesMusicAssistantServer(lowerAudiopath)
  ) {
    return AudioType.Playlist;
  }
  if (isBridgedStreamingService) {
    return AudioType.Spotify;
  }
  if (ctx.inputMode === 'spotify' || audiopath.startsWith('spotify://') || audiopath.startsWith('spotify:')) {
    return AudioType.Spotify;
  }
  if (detectedService === 'radio') {
    if (ctx.metadata.radioControllable === true) {
      return AudioType.File;
    }
    return AudioType.Radio;
  }
  return null;
}

export function getStateAudiotype(ctx: ZoneContext, item?: QueueItem | null): number | null {
  const audiopath = item?.audiopath ?? ctx.queueController.current()?.audiopath ?? ctx.state.audiopath ?? '';
  const resolved = getInputAudioType(ctx, audiopath);
  if (resolved != null) {
    return resolved;
  }
  return item?.audiotype ?? ctx.state.audiotype ?? null;
}

export function getStateFileType(): number {
  return FileType.Playlist;
}

export function isRadioAudiopath(audiopath: string | undefined, audiotype?: number | null): boolean {
  const raw = (audiopath ?? '').trim();
  const lower = raw.toLowerCase();
  if (lower.startsWith('airplay://')) {
    return false;
  }
  if (audiotype === AudioType.File) {
    return false;
  }
  // Audiopath is the authoritative source kind. A stale `audiotype===Radio` left
  // over from a previous radio session would otherwise lock zone state into
  // radio mode for any subsequent non-radio audiopath (library://, spotify:, …):
  // the ZoneStateStore reducer would re-clamp `audiotype` back to 1 and prevent
  // `station` from ever clearing. So when we have a real audiopath, let it
  // decide; only fall back to the audiotype shortcut when no audiopath exists.
  if (raw) {
    if (detectServiceFromAudiopath(raw) === 'radio') {
      return true;
    }
    const decoded = decodeAudiopath(raw);
    if (decoded && detectServiceFromAudiopath(decoded) === 'radio') {
      return true;
    }
    return false;
  }
  return audiotype === AudioType.Radio;
}

export function isLineInAudiopath(audiopath: string | undefined): boolean {
  const raw = (audiopath ?? '').trim().toLowerCase();
  return raw.startsWith('linein:') || raw.startsWith('linein://');
}

export function parseLineInInputId(audiopath: string | undefined): string | null {
  if (!audiopath) {
    return null;
  }
  const decoded = decodeAudiopath(audiopath) || audiopath;
  const match = decoded.trim().match(/^linein:(?:\/\/)?(.+)$/i);
  if (!match || !match[1]) {
    return null;
  }
  const inputId = match[1].trim();
  return inputId.length ? inputId : null;
}

export function toRadioAudiopath(audiopath: string | undefined): string {
  const raw = (audiopath ?? '').trim();
  if (!raw) {
    return '';
  }
  const lower = raw.toLowerCase();
  if (lower.startsWith('tunein:') || lower.startsWith('radio:')) {
    return raw;
  }
  return encodeAudiopath(raw, 'station', 'tunein', true);
}

export function resolveAlertEventType(type: string): AudioEventType {
  switch (type.toLowerCase()) {
    case 'bell':
      return AudioEventType.Bell;
    case 'buzzer':
    case 'wecker':
    case 'clock':
    case 'alarmclock':
    case 'alarm-clock':
      return AudioEventType.Buzzer;
    case 'tts':
      return AudioEventType.TTS;
    case 'error_tts':
    case 'error-tts':
      return AudioEventType.ErrorTTS;
    case 'uploaded':
      return AudioEventType.UploadedFile;
    case 'alarm':
      return AudioEventType.Alarm;
    case 'fire':
    case 'firealarm':
      return AudioEventType.Fire;
    case 'identify':
      return AudioEventType.Identify;
    default:
      return AudioEventType.Unknown;
  }
}

export function deriveRadioStationLabel(audiopath: string | undefined): string | undefined {
  const raw = (audiopath ?? '').trim();
  if (!raw) {
    return undefined;
  }
  const rpMatch = /^radioparadise:(?:\/\/)?([^/?#]+)/i.exec(raw);
  if (rpMatch && rpMatch[1]) {
    const label = RADIO_PARADISE_ID_LABELS.get(rpMatch[1]);
    return label || 'Radio Paradise';
  }
  const decoded = decodeAudiopath(raw) ?? raw;
  const decodedRpMatch = /^radioparadise:(?:\/\/)?([^/?#]+)/i.exec(decoded);
  if (decodedRpMatch && decodedRpMatch[1]) {
    const label = RADIO_PARADISE_ID_LABELS.get(decodedRpMatch[1]);
    return label || 'Radio Paradise';
  }
  if (!/^https?:\/\//i.test(decoded)) {
    return undefined;
  }
  try {
    const url = new URL(decoded);
    const host = url.hostname.replace(/^www\./i, '').trim();
    if (host.endsWith('radioparadise.com')) {
      const path = url.pathname.replace(/\/$/, '').toLowerCase();
      const label = RADIO_PARADISE_PATH_LABELS.get(path);
      return label || 'Radio Paradise';
    }
    // A stream host is transport metadata, not a station name. TuneIn/custom
    // metadata resolves the human-readable station separately.
    return undefined;
  } catch {
    return undefined;
  }
}

export function isLikelyHostLabel(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }
  if (/\s/.test(trimmed)) {
    return false;
  }
  return /^[a-z0-9.-]+$/i.test(trimmed) && trimmed.includes('.');
}

export function resolveSourceName(
  audiotype: number | null | undefined,
  ctx: ZoneContext,
  current?: QueueItem | null,
): string | undefined {
  if (audiotype === null) {
    return undefined;
  }
  if (audiotype === 4) {
    return ctx.name;
  }
  if (audiotype === 5) {
    if (ctx.inputMode === 'musicassistant') {
      return getMusicAssistantUserId(current?.audiopath ?? ctx.state.audiopath);
    }
    // Spotify reports simply as "Spotify" (direct playback and Connect alike),
    // matching the stock Loxone audioserver — not "Spotify Connect" or the bare
    // account username.
    return 'Spotify';
  }
  return ctx.sourceMac;
}

export function stripSpotifyPrefix(value: string): string {
  if (!value) {
    return value;
  }
  return value.toLowerCase().startsWith('spotify@') ? value.slice('spotify@'.length) : value;
}
