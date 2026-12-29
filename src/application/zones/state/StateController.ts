import type { ZoneTransportCapabilities } from '@/application/zones/playback/transportCapabilities';
import type { ZoneConfig } from '@/domain/config/types';
import type { ZoneState } from '@/domain/zones/zoneState';
import type { HeardSource } from '@/ports/types/heardSource';

/** A speaker that switched itself to a source of its own while it was playing ours. */
export type ExternalTakeover = {
  mediaUrl: string;
  sourceName: string;
  /**
   * The source is an input of the speaker itself, TV audio or a line-in: a source only the
   * speaker switches to, as a Sonos soundbar does when the TV comes on (#545).
   */
  input?: boolean;
};

export interface ZoneStateController {
  start(): Promise<void> | void;
  stop(): Promise<void> | void;
  handleCommand?(command: string, payload?: string): boolean | Promise<boolean>;
  /**
   * What the player does with transport controls while it plays something of its own, or null
   * when it cannot say. Asked only while sonn has no session of its own on the zone.
   */
  getTransportCapabilities?(): ZoneTransportCapabilities | null;
  /**
   * The zone's speaker and the speaker that leads the group it is in on the devices themselves,
   * the same one when it leads (or plays alone); null while it cannot say. For a protocol whose
   * speakers group by themselves, outside sonn's own groups (Sonos).
   */
  getSpeakerGroup?(): SpeakerGroup | null;
  /** The source of its own the player is on, when other rooms may hear it; null otherwise. */
  getOwnSource?(): string | null;
  /** Its sound. `onEnd` is for when it ends by itself. */
  hearOwnSource?(onEnd: () => void): Promise<HeardSource>;
}

/** Ids of a speaker and of the speaker leading its group, as the protocol names them. */
export type SpeakerGroup = {
  playerId: string;
  coordinatorId: string;
};

export type ZoneStateControllerFactoryArgs = {
  zone: ZoneConfig;
  onStatePatch: (zoneId: number, patch: Partial<ZoneState>) => void;
};
