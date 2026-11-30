import type { ContentFolder, ContentFolderItem, RadioMenuEntry } from '@/ports/ContentTypes';
import {
  bluOsPresetAudiopath,
  parseBluOsPresetAudiopath,
  type BluOsZonePlayback,
} from '@/shared/bluos/bluosOwnStream';
import type { BluOsPreset } from '@/shared/bluos/bluosStatus';
import { createLogger } from '@/shared/logging/logger';
import { isHttpUrl } from '@/shared/coverArt';

const PROVIDER_ID = 'bluos';
/** The radio menu entry's logo, in `public/assets/icons`: the BluOS mark as bluos.io publishes it, on a tile. */
export const BLUOS_ICON_FILE = 'bluos-logo.png';
const PLAYER_FOLDER = /^bluos_zone_(\d{1,6})$/;

type FollowedPlayer = { zoneId: number; playback: BluOsZonePlayback };

const log = createLogger('Content', 'BluOS');

/**
 * The presets of the BluOS players sonn follows, as a radio source.
 *
 * A preset is the player's own station, often of a service sonn does not have (its Radio service is
 * Airable, not TuneIn), so the player plays it itself: the row's audiopath names the zone and the
 * preset (`bluos:preset:<zone>:<n>`), and the zone hands that to the player as `/Preset?id=<n>`
 * (`playBluOsPreset`). Listed only while a player can be asked to play (followed, commands live);
 * one player's presets straight away, several players one folder each (`bluos_zone_<zone>`).
 *
 * A preset's own URL can carry service account identifiers: it is never put in a row.
 */
export class BluOsPresetsProvider {
  private readonly followed: () => FollowedPlayer[];
  private readonly iconBaseUrl: () => string;

  constructor(
    options: {
      /** The players sonn follows (`BluOsZonePlaybacks.list`); none without it. */
      followed?: () => FollowedPlayer[];
      /** Where sonn serves `public/assets/icons`, as an address the Loxone app can reach. */
      iconBaseUrl?: () => string;
    } = {},
  ) {
    this.followed = options.followed ?? (() => []);
    this.iconBaseUrl = options.iconBaseUrl ?? (() => '/assets/icons');
  }

  public getMenuEntry(): RadioMenuEntry | null {
    const players = this.players();
    if (players.length === 0) {
      return null;
    }
    return {
      cmd: PROVIDER_ID,
      name: players.length === 1 ? this.playerLabel(players[0]!) : 'BluOS',
      icon: `${this.iconBaseUrl()}/${BLUOS_ICON_FILE}`,
      root: 'start',
      description: "The player's own presets, played by the player itself.",
    };
  }

  public async getFolder(folderId: string, offset: number, limit: number): Promise<ContentFolder | null> {
    const players = this.players();
    if (folderId === 'start' && players.length > 1) {
      const items = players.map(
        (player): ContentFolderItem => ({
          id: `bluos_zone_${player.zoneId}`,
          name: this.playerLabel(player),
          title: this.playerLabel(player),
          kind: 'folder',
          provider: PROVIDER_ID,
        }),
      );
      return { id: folderId, name: 'BluOS', start: offset, totalitems: items.length, items: items.slice(offset, offset + limit) };
    }
    const wanted = folderId === 'start' ? (players[0]?.zoneId ?? null) : Number(PLAYER_FOLDER.exec(folderId)?.[1] ?? NaN);
    const player = players.find((candidate) => candidate.zoneId === wanted);
    if (!player) {
      return null;
    }
    let presets: BluOsPreset[] = [];
    try {
      presets = await player.playback.presets();
    } catch (error) {
      log.debug('bluos presets not read', {
        zoneId: player.zoneId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    const items = presets.map((preset) => this.toItem(player.zoneId, preset)).filter((item): item is ContentFolderItem => item !== null);
    return {
      id: folderId,
      name: this.playerLabel(player),
      start: offset,
      totalitems: items.length,
      items: items.slice(offset, offset + limit),
    };
  }

  private players(): FollowedPlayer[] {
    return this.followed().filter((player) => player.playback.acceptsPlayback());
  }

  private playerLabel(player: FollowedPlayer): string {
    return player.playback.playerName() || `BluOS ${player.zoneId}`;
  }

  private toItem(zoneId: number, preset: BluOsPreset): ContentFolderItem | null {
    const audiopath = bluOsPresetAudiopath(zoneId, preset.id);
    // A preset the player numbers outside what can be asked of it (`/Preset?id=` 1 to 9999) is not
    // listed: its row would not be recognised as a preset, and would go to sonn's own queue.
    if (!parseBluOsPresetAudiopath(audiopath)) {
      return null;
    }
    const name = preset.name.trim() || `Preset ${preset.id}`;
    // Only an absolute logo: a path on the player would have the app fetch from the player itself.
    const cover = preset.image && isHttpUrl(preset.image) ? preset.image : '';
    return {
      id: `bluos_preset_${zoneId}_${preset.id}`,
      name,
      title: name,
      kind: 'radio',
      tag: 'radio',
      audiopath,
      coverurl: cover,
      thumbnail: cover,
      provider: PROVIDER_ID,
      items: 0,
    } satisfies ContentFolderItem;
  }
}
