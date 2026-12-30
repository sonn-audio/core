import type { ComponentLogger } from '@/shared/logging/logger';
import type { ZoneState } from '@/domain/zones/zoneState';
import type { AudioManager } from '@/application/playback/audioManager';
import { isHeardAlong, type PlaybackSession } from '@/ports/types/playback';
import type { ZoneRepository } from '@/application/zones/ZoneRepository';
import type { QueueItem } from '@/application/zones/internal/zoneTypes';
import {
  resolveZoneStateControllerId,
  stateControllerNamesItsOwnSources,
  stateControllerReportsItsTakeovers,
} from '@/application/zones/state/authorityPolicies';
import type { ExternalTakeover } from '@/application/zones/state/StateController';
import { VolumeAfterInput } from '@/application/zones/state/volumeAfterInput';

export type ExternalStateRouterDeps = {
  zones: ZoneRepository;
  audioManager: Pick<AudioManager, 'hasActiveLocalSession' | 'getSession' | 'stopPlayback' | 'keyOfRoom'> &
    Partial<Pick<AudioManager, 'outputHasTakenStream'>>;
  applyPatch: (zoneId: number, patch: Partial<ZoneState>, force?: boolean) => void;
  notifyQueueUpdated: (zoneId: number, queueSize: number) => void;
  /**
   * End the zone's own session and whatever feeds it, as a stop would, but leave the speaker
   * alone: it is playing something else now. False when the zone had nothing of its own going.
   */
  yieldToExternalSource: (zoneId: number, takeover: ExternalTakeover) => boolean;
  /**
   * Drop the radio name sonn kept from a session of its own; true when the zone's station line was
   * cleared. See `ZoneStateStore.forgetRadioStation`.
   */
  forgetRadioStation?: (zoneId: number) => boolean;
  /**
   * Drop the album or playlist the zone's queue was started from; true when the zone was showing
   * it. See `forgetPlayContext`.
   */
  forgetPlayContext?: (zoneId: number) => boolean;
  /**
   * The leader whose group the zone's speaker is in on the devices themselves: the leader's
   * speaker plays and this one follows it. Null when it plays its own. See
   * `ZoneManager.deviceGroupLeaderOf`.
   */
  deviceGroupLeaderOf?: (zoneId: number) => number | null;
  /** Put the leader's state on the member; see `GroupingCoordinator.syncMemberToLeader`. */
  syncMemberToLeader?: (memberId: number, leaderId: number) => void;
  /** Set the zone's volume, as its state has it, on its speaker again; see `VolumeAfterInput`. */
  setVolumeAgain?: (zoneId: number) => void;
  log: ComponentLogger;
};

/**
 * Routes state-controller updates (BeoLink, MA, Sonos, etc.) into the zone.
 *
 * The state controller is the source of truth for what the speaker is actually
 * playing — even when we have a local audio session feeding it. Patches are
 * therefore applied unconditionally, with one narrow exception: while a local
 * session is active we suppress `time` and `duration` because some controllers
 * (notably MA, which treats our HTTP stream as a radio source) report jittery
 * or bogus position for our own content. The local ticker remains authoritative
 * for those two fields; everything else (mode/title/artist/album/cover/audiopath/
 * volume) propagates so external takeovers and source changes surface in Loxone
 * the moment the controller observes them.
 */
/** What a player says about the item it plays, as opposed to how it plays it. */
const DESCRIPTIVE_KEYS = ['title', 'artist', 'album', 'coverurl', 'station', 'sourceName', 'audiotype'] as const;

export class ExternalStateRouter {
  private readonly deps: ExternalStateRouterDeps;
  // The leader each member zone was last put in step with; see `onStatePatch`.
  private readonly deviceGroupLeaders = new Map<number, number>();
  // Zones whose speaker holds a paused source of its own that is reported as stop; see `onPowerOff`.
  private readonly foreignPausesReportedAsStop = new Set<number>();
  private readonly volumeAfterInput = new VolumeAfterInput();

  constructor(deps: ExternalStateRouterDeps) {
    this.deps = deps;
  }

  /**
   * The zone's power manager switched the zone off. A speaker that still holds a paused source of
   * its own (Spotify paused in the Spotify app) kept the zone at pause for Loxone, and a T5 single
   * click only starts a player that is off: on a paused one it is volume up, so the Touch could
   * not start the room again (#518). Once sonn itself has switched the zone off, it reports stop,
   * and keeps doing so when the speaker repeats its pause, until the speaker plays or stops.
   */
  public onPowerOff(zoneId: number): void {
    const ctx = this.deps.zones.get(zoneId);
    if (!ctx || ctx.state?.mode !== 'pause') return;
    const controllerId = resolveZoneStateControllerId(ctx.config);
    if (controllerId === 'internal') return;
    if ((this.deps.deviceGroupLeaderOf?.(zoneId) ?? null) !== null) return;
    // A pause of sonn's own keeps its session, and that session is the resume point.
    if (this.deps.audioManager.getSession(this.deps.audioManager.keyOfRoom(zoneId))) return;
    this.foreignPausesReportedAsStop.add(zoneId);
    this.deps.log.info('paused external source reported as stop after power off', {
      zoneId,
      controller: controllerId,
      source: ctx.state.sourceName,
    });
    this.deps.applyPatch(zoneId, { mode: 'stop' });
  }

  /** Music is about to take the zone's speaker off an input of its own; see `VolumeAfterInput`. */
  public keepVolumeAfterInput(zoneId: number): void {
    this.volumeAfterInput.expect(zoneId);
  }

  public onStatePatch(zoneId: number, incoming: Partial<ZoneState>): void {
    const ctx = this.deps.zones.get(zoneId);
    if (!ctx) {
      return;
    }
    const kept = this.volumeAfterInput.onReport(zoneId, incoming, ctx.state?.volume);
    if (kept.setAgain) {
      this.deps.log.info('speaker set a volume of its own as it left its input; the zone keeps its own', {
        zoneId,
        reported: incoming.volume,
        volume: ctx.state.volume,
      });
      this.deps.setVolumeAgain?.(zoneId);
    }
    let patch = kept.patch;
    if (patch !== incoming && Object.keys(patch).length === 0) return;
    if (this.foreignPausesReportedAsStop.has(zoneId) && 'mode' in patch) {
      if (patch.mode === 'pause' && !this.deps.audioManager.getSession(this.deps.audioManager.keyOfRoom(zoneId))) {
        patch = { ...patch };
        delete patch.mode;
        if (Object.keys(patch).length === 0) return;
      } else {
        this.foreignPausesReportedAsStop.delete(zoneId);
      }
    }
    const controllerId = resolveZoneStateControllerId(ctx.config);
    if (controllerId === 'internal') {
      this.deps.applyPatch(zoneId, patch);
      return;
    }
    const leader = this.deps.deviceGroupLeaderOf?.(zoneId) ?? null;
    if (leader !== null) {
      // The member's own connection knows nothing of what its group plays: a Sonos member reports
      // an idle player, and each volume step on it put the zone at stop under the group's name
      // while the room played on (#481). What it plays is the group's, mirrored from the leader;
      // only its level is its own.
      if (this.deviceGroupLeaders.get(zoneId) !== leader) {
        // Once, on joining: the leader's later changes reach the member through the group mirror,
        // which carries only what changed. Without it a member grouped in the speakers' own app
        // went on showing its own last cover and duration under the leader's title (#481).
        this.deviceGroupLeaders.set(zoneId, leader);
        this.deps.syncMemberToLeader?.(zoneId, leader);
      }
      const own: Partial<ZoneState> = {};
      if (patch.volume !== undefined) own.volume = patch.volume;
      if (patch.muted !== undefined) own.muted = patch.muted;
      if (Object.keys(own).length > 0) this.deps.applyPatch(zoneId, own);
      return;
    }
    this.deviceGroupLeaders.delete(zoneId);
    const hasActiveLocalSession = this.deps.audioManager.hasActiveLocalSession(this.deps.audioManager.keyOfRoom(zoneId));
    if (hasActiveLocalSession) {
      const propagated: Partial<ZoneState> = { ...patch };
      delete propagated.time;
      delete propagated.duration;
      // A controller that cannot name what it plays (Sonos always reports '') says nothing
      // about our content. Taking its empty audiopath blanked the path of the stream we were
      // playing, so a favourite saved from the app came out empty and would not play (#439).
      // A speaker that really went elsewhere ends the session first (onExternalTakeover).
      if (propagated.audiopath === '') {
        delete propagated.audiopath;
      }
      if ('mode' in propagated && this.deps.audioManager.outputHasTakenStream?.(this.deps.audioManager.keyOfRoom(zoneId)) === false) {
        // The speaker has not connected to this stream yet, so what it says plays is what it played
        // before. A Sonos ends the previous stream's session when it is handed the next one, and
        // its stop in that moment went to Loxone, whose app showed playback as failed between two
        // tracks (#512).
        delete propagated.mode;
      }
      if (stateControllerReportsItsTakeovers(controllerId)) {
        // A speaker that went elsewhere has ended the session by now, so this is our stream, or
        // the item the speaker played before it took ours. Its title and cover put the previous
        // song's cover back on a station that had just started (#478).
        for (const key of DESCRIPTIVE_KEYS) {
          delete propagated[key];
        }
      }
      if (Object.keys(propagated).length === 0) return;
      this.deps.applyPatch(zoneId, propagated);
      return;
    }
    const session = this.deps.audioManager.getSession(this.deps.audioManager.keyOfRoom(zoneId));
    // One that other rooms hear the speaker's own source from goes with it, not against it.
    if (session && !isHeardAlong(session)) {
      if (isOwnPauseEcho(session, patch, stateControllerReportsItsTakeovers(controllerId))) {
        // Not a stale session: it is the pause we just performed, coming back at us. Sonos does
        // not pause a length-less HTTP stream — it drops the connection and reports STOPPED —
        // so tearing the session down here is what left the zone with nothing to resume and the
        // follow-up play deflected to the controller (issue #345). Keep the session (its source
        // and elapsed position are the resume point) and keep reporting 'pause': the local state
        // is authoritative for our own content, exactly as time/duration are above.
        const propagated: Partial<ZoneState> = { ...patch };
        delete propagated.mode;
        delete propagated.time;
        delete propagated.duration;
        if (Object.keys(propagated).length === 0) return;
        this.deps.applyPatch(zoneId, propagated);
        return;
      }
      if (session.state === 'playing' && session.playbackSource && !namesWhatPlays(patch)) {
        // A report with no mode and no item says nothing about whose stream plays: a Sonos sends
        // its position every few seconds, and only while it is playing. One that came in while the
        // speaker played out its buffer, between dropping our stream before a song change and
        // asking for it again eight seconds later, cleared the session, and the speaker came back
        // to no stream and stopped (#479). Only a report that says what plays can end it.
        const propagated: Partial<ZoneState> = { ...patch };
        delete propagated.time;
        delete propagated.duration;
        if (Object.keys(propagated).length === 0) return;
        this.deps.applyPatch(zoneId, propagated);
        return;
      }
      // Session object can outlive real output playback; drop it before accepting external authority.
      this.deps.audioManager.stopPlayback(this.deps.audioManager.keyOfRoom(zoneId));
      this.deps.log.info('cleared stale local session before external state patch', {
        zoneId,
        controller: controllerId,
      });
    }
    // The container sonn's queue was started from is kept for as long as the zone's input stays
    // what it was, and the speaker going to a source of its own does not always change that input.
    // Loxone shows the container's name in place of the album, so the album or playlist of the
    // last queue stayed under a track picked in the Sonos app (#491). A controller that reports
    // its takeovers never names our own stream, so a report that names an item, with no session
    // of ours left, is the speaker's own source and the zone no longer plays from that container.
    const forgotContext =
      stateControllerReportsItsTakeovers(controllerId) &&
      'title' in patch &&
      this.deps.forgetPlayContext?.(zoneId) === true;
    if (forgotContext) {
      this.deps.applyPatch(zoneId, patch, true);
      return;
    }
    // A controller whose player names its own sources (BluOS) says what plays with an explicit
    // station line, empty for none. sonn's own radio name, kept for its own radio, would otherwise
    // be put on the player's radio (seen live: a station of the player shown as the last radio sonn
    // played).
    if ('station' in patch && stateControllerNamesItsOwnSources(controllerId) && this.deps.forgetRadioStation?.(zoneId)) {
      this.deps.applyPatch(zoneId, patch, true);
      return;
    }
    this.deps.applyPatch(zoneId, patch);
  }

  /**
   * The speaker switched itself to a source of its own while it was playing ours (#430: a Sonos
   * soundbar going to TV audio when the TV comes on). The zone gives the speaker up, the way a
   * stop would, so that the next track of its session is not pushed to the speaker and does not
   * take it back. It stays that way until somebody picks something for the zone again.
   */
  public onExternalTakeover(zoneId: number, takeover: ExternalTakeover): void {
    const ctx = this.deps.zones.get(zoneId);
    if (!ctx) return;
    const controllerId = resolveZoneStateControllerId(ctx.config);
    if (controllerId === 'internal') return;
    if (!this.deps.yieldToExternalSource(zoneId, takeover)) return;
    this.deps.log.info('zone yielded its speaker to an external source', {
      zoneId,
      controller: controllerId,
      source: takeover.sourceName,
      mediaUrl: takeover.mediaUrl,
    });
  }

  public onQueueMirror(zoneId: number, items: QueueItem[], currentIndex: number): void {
    const ctx = this.deps.zones.get(zoneId);
    if (!ctx) return;
    // Only mirror MA's queue when there's no local audio session — when we're
    // streaming our own content into MA, the local queue is authoritative.
    if (this.deps.audioManager.hasActiveLocalSession(this.deps.audioManager.keyOfRoom(zoneId))) {
      return;
    }
    const safeIndex = Math.max(0, Math.min(items.length - 1, Math.floor(currentIndex)));
    ctx.queueController.setItems(items, safeIndex);
    // Mark the zone as queue-driven so the Loxone app renders the queue UI:
    //   - audiotype = 2 (Playlist) tells the app "we're playing from a queue"
    //   - qid is the unique_id of the current item
    //   - queueAuthority = local mirrors the existing playContent flow
    const current = items[safeIndex];
    if (current) {
      const patch: Partial<ZoneState> = {
        audiopath: current.audiopath,
        audiotype: 2,
        qindex: safeIndex,
        qid: current.unique_id,
        queueAuthority: 'local',
      };
      this.deps.applyPatch(zoneId, patch);
    }
    this.deps.notifyQueueUpdated(zoneId, items.length);
  }
}

/** Whether a report says what the player plays, or whether it plays, rather than only where or how loud. */
function namesWhatPlays(patch: Partial<ZoneState>): boolean {
  return 'mode' in patch || 'audiopath' in patch || DESCRIPTIVE_KEYS.some((key) => key in patch);
}

/**
 * True when the patch is the speaker echoing back a pause we performed ourselves.
 *
 * A paused session that still owns a playback source is ours by definition — a zone only reaches
 * that state through our own pause path. What ends it is the device reporting that it is playing
 * again: that is either our resume (which flips the session back to 'playing' first, so it never
 * gets here) or something else taking the speaker over, and then the session really is stale.
 */
function isOwnPauseEcho(session: PlaybackSession, patch: Partial<ZoneState>, reportsItsTakeovers: boolean): boolean {
  if (session.state !== 'paused' || !session.playbackSource) return false;
  if (patch.mode !== 'play') return true;
  // A speaker still playing out our stream says 'play' once more before it drops it: the stop
  // sent on the pause had timed out, the speaker played its buffer for another ten seconds, and
  // that 'play' threw the paused Spotify track away, so play started it from the beginning
  // (#479). A report of our own stream names nothing, as the controller leaves the speaker's
  // title and path out of it; another source names itself, and a takeover is reported apart.
  return reportsItsTakeovers && !('title' in patch) && !('audiopath' in patch) && !('sourceName' in patch);
}
