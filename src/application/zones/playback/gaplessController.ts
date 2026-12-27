import type { ComponentLogger } from '@/shared/logging/logger';
import type { AudioManager } from '@/application/playback/audioManager';
import type { PlaybackSource } from '@/ports/EngineTypes';
import type { PlaybackMetadata } from '@/ports/types/playback';
import type { ZoneContext, QueueAuthority } from '@/application/zones/internal/zoneTypes';
import type { ContentPort } from '@/ports/ContentPort';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { ZoneState } from '@/domain/zones/zoneState';
import type { RecentsManager } from '@/application/zones/recents/recentsManager';
import type { ZoneRepository } from '@/application/zones/ZoneRepository';
import type { ZoneAudioHelpers } from '@/application/zones/internal/zoneAudioHelpers';
import { resolvePlaybackSource } from '@/application/playback/sourceResolver';
import { buildQueueItemPlaybackPatch } from '@/application/zones/playback/patchBuilder';
import { followsLeaderStream } from '@/application/zones/helpers/groupFollower';

/** How long before the end of a track the next one is lined up. */
const ARM_AHEAD_SEC = 20;
/**
 * How much earlier still for a local file, as a share of its length.
 *
 * A file bound for a FLAC output is decoded at up to 1.1 times real time, so its decoder can be
 * done a tenth of the track before the room is — and a decoder that has finished has nothing left
 * to join onto. A stream is decoded in real time and needs no such margin; holding its successor's
 * connection open for minutes would be asking for a timeout.
 */
const FILE_ARM_AHEAD_SHARE = 0.11;
/**
 * The shortest station song that is joined onto, or joined on.
 *
 * A join is made in the engine some seconds before the room hears it, as far ahead as the outputs
 * buffer, and only when the room gets there is the song after it lined up. A station announcement of
 * five seconds is over in the engine before that: nothing is lined up behind it, the stream ends, and
 * the room that was told nothing goes quiet. Such a song starts and ends as a session of its own.
 */
const STATION_JOIN_MIN_SEC = 60;
/** How long the end of a track waits for a join that is under way but not yet reported. */
const JOIN_WAIT_MS = 3000;
/**
 * How long the end of a Spotify track waits for the next one to come on.
 *
 * Its run only starts once the track before it has played out, and an engine that is slow to sign
 * in has been measured at thirteen seconds. The room is silent either way; starting the track again
 * from scratch would only make that longer. Soloist gives up on a start well within this.
 */
const SPOTIFY_JOIN_WAIT_MS = 60_000;

interface GaplessEntry {
  nextAudiopath: string;
  nextQueueIndex: number;
  metadata: PlaybackMetadata;
  /** Set once the engine has joined the next track on; null while it is only lined up. */
  joined: { source: PlaybackSource; engineSession: number | null } | null;
  /** Settles when the engine reports: true for joined, false for not going to happen. */
  outcome: Promise<boolean>;
  /**
   * Set for a station that plays song after song as files of its own: the next song is not a queue
   * item but the station's to name. `commit` moves the station over to it.
   */
  station?: { commit: (() => boolean) | null };
  /**
   * Set for a Spotify track, which follows on in the zone's sound card rather than in the engine:
   * the account it plays from, and once it plays, how long the stream went without audio first.
   */
  spotify?: { user?: string; gapMs: number | null };
}

/** A station whose songs are files, and that can say which one comes next. */
export interface SongStation {
  isStationAudiopath(audiopath: string): boolean;
  peekNextSong(zoneId: number): Promise<{
    song: {
      url: string;
      stationLabel: string;
      track?: { title: string; artist: string; album: string; coverurl?: string; durationSec: number };
    };
    commit: () => boolean;
  } | null>;
  /** Shows the song the zone has gone over to. */
  showSong(
    zoneId: number,
    song: { title: string; artist: string; album?: string; coverurl?: string; duration?: number; controllable?: boolean },
  ): void;
}

export interface GaplessControllerDeps {
  zoneRepo: ZoneRepository;
  audioManager: AudioManager;
  audioHelpers: ZoneAudioHelpers;
  contentPort: ContentPort;
  configPort: ConfigPort;
  recentsManager: RecentsManager;
  log: ComponentLogger;
  applyPatch: (zoneId: number, patch: Partial<ZoneState>, force?: boolean) => void;
  isLocalQueueAuthority: (authority: QueueAuthority | undefined | null) => boolean;
  /** Radio Paradise: one queue item, and a new file for every song. */
  songStation?: SongStation;
  /** Play the next Spotify track on in the zone's stream once the current one has played out. */
  lineUpSpotify?: (zoneId: number, audiopath: string, user?: string) => Promise<{ gapMs: number } | null>;
  /** Forget a Spotify line-up that is no longer wanted. */
  dropSpotifyLineUp?: (zoneId: number) => void;
}

/**
 * Lets one track run into the next with nothing in between.
 *
 * The end of a track used to stop its session and start another, and every output was told to play
 * a new stream. On a live album, a symphony or a mix, that is a silence where the recording has
 * none. Here the next track is handed to the engine shortly before the current one ends; the
 * engine joins it onto the same stream at the last sample (see `GaplessAppender`), and when the
 * room has finished hearing the outgoing track this controller moves the queue, the clock and
 * what the clients show over to the next one. No output is told anything, because for the outputs
 * nothing happened.
 *
 * Whatever goes wrong on the way leaves the old behaviour: no entry, no join, and the end of the
 * track starts the next one as a session of its own.
 */
export class GaplessController {
  private readonly state = new Map<number, GaplessEntry>();

  constructor(private readonly deps: GaplessControllerDeps) {}

  private enabled(): boolean {
    const audio = this.deps.configPort.getSystemConfig()?.audioserver;
    // Crossfade is the other way of getting from one track to the next, and has the floor when on.
    return audio?.gapless !== false && !((audio?.crossfadeSec ?? 0) > 0);
  }

  /** Drop whatever is lined up for a zone: something else is about to decide what plays next. */
  public clear(zoneId: number): void {
    const entry = this.state.get(zoneId);
    if (!entry) {
      return;
    }
    this.state.delete(zoneId);
    if (entry.spotify) {
      this.deps.dropSpotifyLineUp?.(zoneId);
    } else {
      this.deps.audioManager.disarmGapless(this.deps.audioManager.keyOfRoom(zoneId));
    }
  }

  public onPosition(zoneId: number, time: number, duration: number): void {
    const lined = this.state.get(zoneId);
    if (lined) {
      // A join belongs to the engine session it was made in. A stop, a seek or a restart since then
      // replaced that session, and what was joined onto it went with it.
      if (!lined.joined || this.deps.audioManager.isOnEngineSession(this.deps.audioManager.keyOfRoom(zoneId), lined.joined.engineSession)) {
        return;
      }
      this.state.delete(zoneId);
    }
    if (!this.enabled()) return;
    const session = this.deps.audioManager.getSession(this.deps.audioManager.keyOfRoom(zoneId));
    // A station's song has its length on the session. The zone's clock reports none for it: what
    // the zone shows as the length is the station's to say, so the clock's own is held back, and
    // with a length of nothing no song was ever lined up.
    if (
      !(duration > 0) &&
      session?.duration &&
      this.deps.songStation?.isStationAudiopath(session.metadata?.audiopath ?? '')
    ) {
      duration = session.duration;
    }
    if (!duration || duration <= 0) return;
    const remaining = duration - time;
    if (remaining <= 0) return;
    const kind = session?.playbackSource?.kind;
    if (!session || session.state !== 'playing' || session.metadata?.isRadio) return;
    // A pipe is the zone's sound card, which only Spotify follows on in.
    const spotify = kind === 'pipe';
    if (kind !== 'file' && kind !== 'url' && !(spotify && this.deps.lineUpSpotify)) return;
    const armAhead = ARM_AHEAD_SEC + (kind === 'file' ? duration * FILE_ARM_AHEAD_SHARE : 0);
    if (remaining > armAhead) return;
    const ctx = this.deps.zoneRepo.get(zoneId);
    if (!ctx || ctx.alert || ctx.inputMode === 'alert') return;
    if (!this.deps.isLocalQueueAuthority(ctx.queue.authority)) return;
    // A Squeezelite player is told how long its track is and closes the stream when it gets there,
    // so a stream that runs on would be cut off. A member playing its leader's stream has no
    // transitions of its own.
    if (ctx.outputs.some((output) => output.type === 'squeezelite') || followsLeaderStream(ctx.outputs)) return;
    // The same for a stream sent with a set length, as a Sonos gets its MP3: it is closed where the
    // track ends. The next Spotify track played on in it, the speaker dropped the stream at the
    // boundary and went quiet for the rest of that track (#523).
    if (ctx.outputs.some((output) => output.getHttpPreferences?.()?.httpProfile === 'forced_content_length')) return;

    // A station that plays its songs as files has one queue item and a next song all the same. Every
    // song used to be a session of its own: seven to thirteen seconds of nothing between two (#479).
    const currentPath = ctx.queueController.current()?.audiopath ?? '';
    if (!spotify && this.deps.songStation?.isStationAudiopath(currentPath)) {
      if (duration < STATION_JOIN_MIN_SEC) return;
      this.register(ctx, {
        nextAudiopath: currentPath,
        nextQueueIndex: ctx.queueController.currentIndex(),
        metadata: { title: '', artist: '', album: '', audiopath: currentPath, isRadio: false },
        joined: null,
        outcome: Promise.resolve(false),
        station: { commit: null },
      });
      return;
    }

    const nextIndex = ctx.queueController.nextIndex();
    if (nextIndex < 0 || nextIndex === ctx.queueController.currentIndex()) return;
    const next = ctx.queue.items[nextIndex];
    if (!next) return;
    const { audioHelpers } = this.deps;
    if (spotify) {
      // One Spotify track after another, both from this queue: anything else on either side starts
      // as a session of its own.
      if (!audioHelpers.isSpotifyAudiopath(currentPath) || !audioHelpers.isSpotifyAudiopath(next.audiopath)) {
        return;
      }
    } else if (
      audioHelpers.isRadioAudiopath(next.audiopath, next.audiotype) ||
      audioHelpers.isMusicAssistantAudiopath(next.audiopath) ||
      audioHelpers.isSpotifyAudiopath(next.audiopath)
    ) {
      return;
    }

    const metadata: PlaybackMetadata = {
      title: next.title || '',
      artist: next.artist || '',
      album: next.album || '',
      coverurl: next.coverurl,
      duration: next.duration,
      audiopath: next.audiopath,
      station: next.station,
      isRadio: false,
    };
    this.register(ctx, {
      nextAudiopath: next.audiopath,
      nextQueueIndex: nextIndex,
      metadata,
      joined: null,
      outcome: Promise.resolve(false),
      spotify: spotify ? { user: next.user || undefined, gapMs: null } : undefined,
    });
  }

  private register(ctx: ZoneContext, entry: GaplessEntry): void {
    const zoneId = ctx.id;
    // Registered first: `lineUp` checks that its entry is still the zone's before it goes on.
    this.state.set(zoneId, entry);
    entry.outcome = this.lineUp(ctx, entry).catch(() => false);
    void entry.outcome.then((joined) => {
      // Nothing lined up after all: forget it, so the end of the track is an ordinary one.
      if (!joined && this.state.get(zoneId) === entry) {
        this.state.delete(zoneId);
      }
    });
  }

  private async lineUp(ctx: ZoneContext, entry: GaplessEntry): Promise<boolean> {
    const zoneId = ctx.id;
    if (entry.spotify) {
      return this.lineUpSpotify(zoneId, entry, entry.spotify);
    }
    const owner = entry.station ? null : this.deps.audioHelpers.providerForAudiopath(entry.nextAudiopath);
    const source: PlaybackSource | null = entry.station
      ? await this.nextStationSong(zoneId, entry)
      : owner
      ? (
          await this.deps.contentPort
            .resolvePlaybackSource({ audiopath: entry.nextAudiopath, requester: { kind: 'zone', zoneId } })
            .catch(() => null)
        )?.playbackSource ?? null
      : resolvePlaybackSource(entry.nextAudiopath);
    if (!source || this.state.get(zoneId) !== entry) {
      return false;
    }
    const splice = await this.deps.audioManager.armGapless(this.deps.audioManager.keyOfRoom(zoneId), source, entry.metadata);
    if (!splice || this.state.get(zoneId) !== entry) {
      return false;
    }
    entry.joined = { source: splice.source, engineSession: splice.engineSession };
    this.deps.log.debug('next track joined in the engine; waiting for the room to reach it', {
      zoneId,
      next: entry.nextAudiopath,
      outgoingSec: Math.round((splice.frames / splice.sampleRate) * 10) / 10,
    });
    return true;
  }

  /**
   * The next Spotify track, played on in the stream the zone is hearing.
   *
   * Nothing in the engine changes: the stream it reads simply carries on with the next run's audio.
   * What is left to do when the room gets there is the same as for any join.
   */
  private async lineUpSpotify(
    zoneId: number,
    entry: GaplessEntry,
    spotify: NonNullable<GaplessEntry['spotify']>,
  ): Promise<boolean> {
    const continuation = this.deps.audioManager.pipeContinuation(this.deps.audioManager.keyOfRoom(zoneId));
    if (!continuation || !this.deps.lineUpSpotify) {
      return false;
    }
    const played = await this.deps.lineUpSpotify(zoneId, entry.nextAudiopath, spotify.user);
    if (
      !played ||
      this.state.get(zoneId) !== entry ||
      !this.deps.audioManager.isOnEngineSession(this.deps.audioManager.keyOfRoom(zoneId), continuation.engineSession)
    ) {
      return false;
    }
    spotify.gapMs = played.gapMs;
    entry.joined = { source: continuation.source, engineSession: continuation.engineSession };
    this.deps.log.debug('next spotify track plays on in the stream; waiting for the room to reach it', {
      zoneId,
      next: entry.nextAudiopath,
      gapMs: played.gapMs,
    });
    return true;
  }

  /** The station's next song as a source, with what the zone will show for it noted on the entry. */
  private async nextStationSong(zoneId: number, entry: GaplessEntry): Promise<PlaybackSource | null> {
    const next = await this.deps.songStation?.peekNextSong(zoneId).catch(() => null);
    const track = next?.song.track;
    if (!next || !track || !entry.station || !(track.durationSec >= STATION_JOIN_MIN_SEC)) {
      return null;
    }
    entry.station.commit = next.commit;
    entry.metadata = {
      title: track.title,
      artist: track.artist,
      album: track.album,
      coverurl: track.coverurl,
      duration: track.durationSec,
      audiopath: entry.nextAudiopath,
      station: next.song.stationLabel,
      isRadio: false,
    };
    return resolvePlaybackSource(next.song.url);
  }

  /**
   * The zone clock says the current track is over. True when the next one is already playing on
   * the same stream and everything has been moved over to it; false to let the caller start the
   * next track the ordinary way.
   */
  public async takeOver(ctx: ZoneContext): Promise<boolean> {
    const zoneId = ctx.id;
    const entry = this.state.get(zoneId);
    if (!entry) {
      return false;
    }
    const calledAt = Date.now();
    // The queue may have been edited since the track was lined up; only the track that would have
    // been next anyway may take over.
    const stillNext = (): boolean => {
      if (entry.station) {
        return ctx.queueController.current()?.audiopath === entry.nextAudiopath;
      }
      const index = ctx.queueController.nextIndex();
      return index === entry.nextQueueIndex && ctx.queue.items[index]?.audiopath === entry.nextAudiopath;
    };
    if (!stillNext()) {
      this.clear(zoneId);
      return false;
    }
    if (!entry.joined) {
      // The clock got here before the decoder did — a track a little longer than its metadata says.
      // For Spotify: an engine still signing in, with the room already silent.
      const joined = await Promise.race([
        entry.outcome,
        new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), entry.spotify ? SPOTIFY_JOIN_WAIT_MS : JOIN_WAIT_MS);
          timer.unref?.();
        }),
      ]);
      if (!joined || this.state.get(zoneId) !== entry || !entry.joined || !stillNext()) {
        this.clear(zoneId);
        return false;
      }
    }
    const gapMs = entry.spotify?.gapMs ?? 0;
    if (gapMs > 0) {
      // The clock reached the end as the room heard the last of the outgoing track, and the next one
      // went into the stream this much after that one ended: it reaches the room this much later.
      // Moving the zone over now would put its clock ahead of the music for the whole track, and end
      // it before the room had heard the last of it.
      const wait = calledAt + gapMs - Date.now();
      if (wait > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, wait);
          timer.unref?.();
        });
      }
      if (this.state.get(zoneId) !== entry || !stillNext()) {
        this.clear(zoneId);
        return false;
      }
    }
    this.state.delete(zoneId);
    const metadata: PlaybackMetadata = entry.spotify
      ? {
          ...entry.metadata,
          // As a Spotify track started from the queue carries them.
          queue: ctx.queue.items.map((item) => item.audiopath),
          queueIndex: entry.nextQueueIndex,
        }
      : entry.metadata;
    const session = this.deps.audioManager.adoptGaplessNext(
      this.deps.audioManager.keyOfRoom(zoneId),
      entry.joined.source,
      metadata,
      entry.joined.engineSession,
    );
    if (!session) {
      return false;
    }
    if (entry.station) {
      // What the zone is to show is read off the entry before the clock is reset. The session has
      // taken the entry's metadata as its own, and a patch of the clock writes the length the zone
      // still shows into it: the previous song's. Read after that, every joined song was shown,
      // and had its successor lined up, by the length of the song before it (#496).
      const song = {
        title: entry.metadata.title,
        artist: entry.metadata.artist,
        album: entry.metadata.album,
        coverurl: entry.metadata.coverurl,
        duration: entry.metadata.duration,
        controllable: true,
      };
      // The song is playing either way; a station that went elsewhere is about to say so itself.
      entry.station.commit?.();
      ctx.player.updateStateForCrossfade(session);
      this.deps.applyPatch(zoneId, { mode: 'play', clientState: 'on', power: 'on', time: 0 });
      this.deps.songStation?.showSong(zoneId, song);
      this.deps.log.info('station song changed without a gap', { zoneId, title: song.title });
      return true;
    }
    ctx.queueController.setCurrentIndex(entry.nextQueueIndex);
    ctx.player.updateStateForCrossfade(session);
    const item = ctx.queue.items[entry.nextQueueIndex];
    if (item) {
      this.deps.applyPatch(zoneId, {
        ...buildQueueItemPlaybackPatch(ctx, item, entry.nextQueueIndex, this.deps.audioHelpers),
        mode: 'play',
        clientState: 'on',
        power: 'on',
        time: 0,
        duration: typeof item.duration === 'number' ? Math.max(0, Math.round(item.duration)) : undefined,
      });
      void this.deps.recentsManager.record(zoneId, item);
    }
    this.deps.log.info('track changed without a gap', { zoneId, next: entry.nextAudiopath });
    return true;
  }
}
