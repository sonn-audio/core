import type { BluOsPreset } from '@/shared/bluos/bluosStatus';
import { buildBaseUrl, resolveStreamUrl } from '@/shared/streamUrl';

/**
 * sonn's own stream on a BluOS player.
 *
 * The `bluos` output hands the player the zone's FLAC stream with `/Play?url=`; the zone's state
 * controller, which holds the player's only command queue, sends it. This module is what the two
 * share: the URL, how it is recognised in the player's `/Status`, and the link from the output to
 * the controller that follows the same zone.
 *
 * Verified on hardware: the player reports `service` `http` and the URL exactly as it was given
 * in `streamUrl`; it pauses and resumes such a stream on the same connection; it reconnects to it
 * whenever it ends, and only `/Stop` ends that. See `docs/bluos.md`.
 */

/** sonn's HTTP address as players reach it, as the other HTTP outputs build it. */
export function bluOsStreamBaseUrl(audioserverIp: string | null | undefined): string {
  return buildBaseUrl({ host: audioserverIp });
}

/**
 * The zone's lossless stream, as the player is to fetch it. The extension selects the FLAC profile
 * in sonn's stream handler; `prime` makes every session's URL its own, so the player always sees a
 * new URL for a new session.
 */
export function bluOsStreamUrl(baseUrl: string, musicKey: number, streamId: string): string {
  return resolveStreamUrl({ baseUrl, musicKey, defaultExt: 'flac', prime: streamId });
}

/**
 * True when `url` is one of the streams of this music on sonn's own address (any session, any
 * format). `musicKey` is the key of the music the zone plays, which the url carries.
 */
export function isSonnStreamUrl(url: string | null | undefined, options: { baseUrl: string; musicKey: number }): boolean {
  if (!url) return false;
  let candidate: URL;
  let base: URL;
  try {
    candidate = new URL(url);
    base = new URL(options.baseUrl);
  } catch {
    return false;
  }
  return candidate.protocol === 'http:' && candidate.host === base.host && candidate.pathname.startsWith(`/streams/${options.musicKey}/`);
}

/** Why a play of sonn's on a BluOS zone was not even tried: no controller follows the player. */
export const BLUOS_NOT_FOLLOWED = 'the BluOS player is not followed';

/**
 * What the output, and the player's presets in sonn's radio menu, ask of the zone's controller.
 * Playing, pausing, resuming and stopping go through the controller's command queue and the
 * output's `commands` setting; pause, resume and stop act only while the player is on sonn's own
 * stream, so a session of the player's own is never touched.
 */
export interface BluOsZonePlayback {
  /** The player's name as it reports itself (`/SyncStatus`); empty until it has answered. */
  playerName(): string;
  /** True while the player can be asked to play: followed, with `commands` live. */
  acceptsPlayback(): boolean;
  /** The player's presets, read now. Rejects when the player cannot be asked. */
  presets(): Promise<BluOsPreset[]>;
  /**
   * Has the player play its own preset `id` (`/Preset?id=`): its own radio, with its own quality,
   * display and artwork; sonn sends no audio. Resolves once a reading shows the player playing
   * something of its own; rejects when nothing was sent or the player did not start.
   */
  playPreset(id: number): Promise<void>;
  /** Has the player play `url` (sonn's own stream only); resolves once the player reports it. */
  playStream(url: string): Promise<void>;
  pauseStream(): Promise<void>;
  /** Resumes sonn's paused stream; `url` is played again when the player has nothing loaded. */
  resumeStream(url: string | null): Promise<void>;
  stopStream(): Promise<void>;
}

/**
 * The zones whose controller follows a BluOS player now, and what each can be asked to play. The
 * controller registers itself; the output and the presets ask. One instance, made where the server is
 * put together and handed to each of them.
 */
export class BluOsZonePlaybacks {
  private readonly playbacks = new Map<number, BluOsZonePlayback>();

  /** Called by the zone's controller while it follows the player. Returns the unregistration. */
  public register(zoneId: number, playback: BluOsZonePlayback): () => void {
    this.playbacks.set(zoneId, playback);
    return () => {
      if (this.playbacks.get(zoneId) === playback) this.playbacks.delete(zoneId);
    };
  }

  public get(zoneId: number): BluOsZonePlayback | null {
    return this.playbacks.get(zoneId) ?? null;
  }

  /** Every zone whose controller follows a BluOS player now, by zone id. */
  public list(): Array<{ zoneId: number; playback: BluOsZonePlayback }> {
    return [...this.playbacks.entries()].sort(([a], [b]) => a - b).map(([zoneId, playback]) => ({ zoneId, playback }));
  }
}

const PRESET_AUDIOPATH = /^bluos:preset:(\d{1,6}):(\d{1,4})$/;

/**
 * A player's preset as sonn names it: the zone whose player holds it, and its number there. A preset
 * is the player's own (its account's stations), so it plays on that zone only.
 */
export function bluOsPresetAudiopath(zoneId: number, presetId: number): string {
  return `bluos:preset:${zoneId}:${presetId}`;
}

export function parseBluOsPresetAudiopath(audiopath: string | null | undefined): { zoneId: number; presetId: number } | null {
  const match = PRESET_AUDIOPATH.exec((audiopath ?? '').trim());
  if (!match) return null;
  const zoneId = Number(match[1]);
  const presetId = Number(match[2]);
  return presetId >= 1 ? { zoneId, presetId } : null;
}
