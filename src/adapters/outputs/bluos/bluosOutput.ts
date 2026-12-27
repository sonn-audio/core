import type { HttpPreferences, OutputConfigDefinition, PreferredOutput, ZoneOutput } from '@/ports/OutputsTypes';
import type { PlaybackSession } from '@/ports/types/playback';
import type { ConfigPort } from '@/ports/ConfigPort';
import { BLUOS_OUTPUT_ID } from '@/domain/outputs/bluosOutputConfig';
import { playableRatesUpTo } from '@/adapters/outputs/playableRates';
import { BLUOS_NOT_FOLLOWED, bluOsStreamBaseUrl, bluOsStreamUrl, type BluOsZonePlaybacks } from '@/shared/bluos/bluosOwnStream';
import { musicKeyOfStreamUrl } from '@/shared/streamUrl';
import { createLogger } from '@/shared/logging/logger';

/**
 * The `bluos` output: sonn's own sessions on a BluOS player.
 *
 * The output hands the player the zone's lossless stream — `/Play?url=` with the zone's FLAC URL,
 * as the Music Assistant output does — and nothing else. It sends nothing itself: every request goes
 * through the zone's state controller (`BluOsStateController`), which holds the player's one command
 * queue, the output's `commands` setting (`live` by default) and the reading of what the player
 * plays (`docs/bluos.md`):
 *
 * - `play()` starts sonn's stream on the player, replacing what it plays, and resolves once
 *   the player reports it. It rejects when commands are not `live`, for an alert and when the
 *   player does not take the stream; sonn then ends its session and shows "Playback unavailable".
 * - `pause()`, `resume()` and `stop()` act only while the player is on sonn's stream: a session of
 *   the player's own (AirPlay, Spotify Connect, its radio) is never paused or ended from here.
 *   `stop()` matters: the player reconnects to an ended stream until it is stopped.
 * - No `setVolume()`: the room keeps its level when sonn starts; the zone's volume commands go
 *   to the player through the controller. No `setPosition()`: the stream is live.
 */

export const BLUOS_OUTPUT_DEFINITION: OutputConfigDefinition = {
  id: BLUOS_OUTPUT_ID,
  label: 'BluOS player',
  description:
    "A BluOS player (Bluesound, NAD, …) followed through its own API: the zone shows what the player plays and controls it — pause, play, next, volume — and music started for the zone in sonn plays on the player, as a lossless stream at the source's resolution.",
  fields: [
    {
      id: 'host',
      label: 'Player address',
      type: 'text',
      required: true,
      placeholder: 'IP address or host name',
      description: 'Address of the player on the local network. A fixed address (DHCP reservation) is recommended.',
    },
    {
      id: 'commands',
      label: 'Commands',
      type: 'select',
      // For an admin UI that predates `select` and shows a text box: the default, as a hint.
      placeholder: 'live',
      options: [
        { value: 'live', label: 'Live' },
        { value: 'dry-run', label: 'Dry run' },
        { value: 'disabled', label: 'Follow only' },
      ],
      description:
        "Live (default): the zone controls the player and plays on it. Dry run: what the zone would send is logged, not sent. Follow only: the zone shows what the player does and sends it nothing.",
    },
    {
      id: 'maxVolume',
      label: 'Maximum volume',
      type: 'number',
      placeholder: '100',
      description:
        "Highest level, in percent of the player's scale, that the zone will set (empty or 0: none of its own). A level set higher from elsewhere is left alone until the volume is turned down. The zone's own maximum volume applies as well.",
    },
    {
      id: 'port',
      label: 'API port',
      type: 'number',
      placeholder: '11000',
      advanced: true,
      description: 'Only for players that announce another port (e.g. several players on one device).',
    },
  ],
};

/** Rates a BluOS player was seen to take as FLAC (up to 24 bit, 192 kHz). */
const BLUOS_MAX_SAMPLE_RATE = 192_000;

export const BLUOS_ALERT_UNSUPPORTED = 'alerts are not played on a BluOS player';

export class BluOsOutput implements ZoneOutput {
  public readonly type = BLUOS_OUTPUT_ID;
  private readonly log = createLogger('Output', 'BluOS');
  private readonly zoneId: number;
  private readonly configPort: ConfigPort;
  private readonly playbacks: BluOsZonePlaybacks;

  constructor(zoneId: number, configPort: ConfigPort, playbacks: BluOsZonePlaybacks) {
    this.zoneId = zoneId;
    this.configPort = configPort;
    this.playbacks = playbacks;
  }

  public async play(session: PlaybackSession): Promise<void> {
    if (session.metadata?.isAlert) {
      // An alert would replace the player's session, and BluOS cannot resume it afterwards.
      throw new Error(BLUOS_ALERT_UNSUPPORTED);
    }
    const playback = this.playbacks.get(this.zoneId);
    if (!playback) {
      throw new Error(BLUOS_NOT_FOLLOWED);
    }
    const url = this.streamUrl(session);
    this.log.info('bluos play: handing the player the zone stream', { zoneId: this.zoneId, streamId: session.stream.id });
    await playback.playStream(url);
  }

  public pause(_session: PlaybackSession | null): Promise<void> {
    return this.playbacks.get(this.zoneId)?.pauseStream() ?? Promise.resolve();
  }

  public resume(session: PlaybackSession | null): Promise<void> {
    const url = session?.stream?.id ? this.streamUrl(session) : null;
    return this.playbacks.get(this.zoneId)?.resumeStream(url) ?? Promise.resolve();
  }

  public stop(_session: PlaybackSession | null): Promise<void> {
    return this.playbacks.get(this.zoneId)?.stopStream() ?? Promise.resolve();
  }

  /** Lossless, at the source's rate and depth where the player takes it. */
  public getPreferredOutput(): PreferredOutput {
    return {
      profile: 'flac',
      sampleRate: 44100,
      sampleRates: playableRatesUpTo(BLUOS_MAX_SAMPLE_RATE),
      bitDepth: 16,
      bitDepths: [16, 24],
      channels: 2,
    };
  }

  /**
   * The player asks for ICY and shows its title, takes `StreamUrl` as the artwork and
   * `icy-name` as the first line (a radio's name above its current song), so its own
   * display and app show what sonn plays.
   */
  public getHttpPreferences(): HttpPreferences {
    return { icyEnabled: true, icyArtwork: true, icyStationName: true };
  }

  public dispose(): void {
    // Holds nothing: the controller owns the link to the player.
  }

  private streamUrl(session: PlaybackSession): string {
    const baseUrl = bluOsStreamBaseUrl(this.configPort.getSystemConfig().audioserver?.ip);
    // The session's own url carries the key of the music the room plays.
    return bluOsStreamUrl(baseUrl, musicKeyOfStreamUrl(session.stream.url) ?? this.zoneId, session.stream.id);
  }
}
