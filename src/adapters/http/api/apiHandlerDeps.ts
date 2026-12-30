import type { ApiHandlerDeps } from '@/adapters/http/api/apiHandler';
import { setOutputDelayMs } from '@/adapters/http/outputDelay';
import { buildPublicAudioServersList } from '@/adapters/discovery/audioServersList';
import { AboutService } from '@/adapters/http/api/aboutService';
import { BrowseService } from '@/adapters/http/api/browseService';
import type { CollectionService } from '@/adapters/http/api/collectionService';
import type { DiscoverService } from '@/adapters/http/api/discoverService';
import type { SignInService } from '@/adapters/http/api/signInService';
import { DestinationService } from '@/adapters/http/api/destinationService';
import { encodeContainerRef, resolveUriFromRef } from '@/domain/media/browseRef';
import { toApiQueue } from '@/adapters/http/api/queueProjection';
import { toApiFavorites, toApiRecents } from '@/adapters/http/api/libraryProjection';
import { toApiInput } from '@/adapters/http/api/inputProjection';
import { getZoneEqualizerBands } from '@/domain/zones/equalizer';
import { resizeCoverUrl, resizeTuneInCoverUrl } from '@/shared/coverArt';
import type { ApiEventHub } from '@/adapters/http/api/apiEventHub';
import type { ApiChanger, ApiDisc, ApiInputBalance, ApiRecord, ApiRecordPlayer, ApiGroup, ApiGroupChange, ApiGroupResult, ApiOutput, ApiPlaylist, ApiPowerState, ApiAudioFormat, ApiVolumeLimits, ApiZoneSession } from '@/domain/zones/apiTypes';
import type { ZoneManagerFacade } from '@/application/zones/createZoneManager';
import type { AudioAnalysisService } from '@/application/audio/audioAnalysisService';
import type { AudioAnalysisEvent, AudioAnalysisSubscription } from '@/application/audio/audioAnalysisService';
import type { ApiOutputCapabilities } from '@/domain/zones/apiTypes';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { ForNowService } from '@/adapters/http/api/forNowService';
import type { ListeningLog } from '@/application/listening/listeningLog';
import type { RecentsManager } from '@/application/zones/recents/recentsManager';
import type { FavoritesManager } from '@/application/zones/favorites/favoritesManager';
import type { GroupManagerReadPort, GroupManagerWritePort, GroupMembershipResult } from '@/application/groups/groupManager';
import type { ContentManager } from '@/adapters/content/contentManager';
import type { AlertsPort } from '@/ports/AlertsPort';
import { parseLineInInputId } from '@/application/zones/internal/zoneAudioHelpers';
import type { LineInActivationService } from '@/application/inputs/lineInActivationService';
import type { AudioManager } from '@/application/playback/audioManager';
import type { SonnCorePeerRegistry } from '@/adapters/discovery/sonnCorePeerRegistry';
import type { ServerLifecycle } from '@/domain/server/lifecycle';
import { buildHealthReport } from '@/adapters/http/api/healthReport';

/**
 * The Loxone link as a health signal, or null when Loxone is not part of this install.
 *
 * A server nobody ever pointed a Miniserver at should not report a Loxone check at all —
 * an absent integration is not a degraded one.
 */
function loxoneHealthInputs(
  audioserver: { paired?: boolean; loxoneEnabled?: boolean } | undefined,
): { enabled: boolean; paired: boolean } | null {
  const enabled = audioserver?.loxoneEnabled === true;
  const paired = audioserver?.paired === true;
  return enabled || paired ? { enabled, paired } : null;
}

/**
 * Hosts the public HTTP gateway (admin UI, API stub, music streaming, Sendspin).
 */

/** A local playlist as the API publishes it: a browse ref for an id, and the counts. */
function toApiPlaylist(playlist: {
  id: string;
  name: string;
  tracks: number;
  audiopath: string;
  coverurl?: string;
}): ApiPlaylist {
  return {
    id: encodeContainerRef({
      kind: 'playlist',
      service: 'library',
      folderId: playlist.audiopath,
    }),
    name: playlist.name,
    tracks: playlist.tracks,
    ...(playlist.coverurl ? { coverUrl: playlist.coverurl } : {}),
  };
}

/**
 * The zone operations the public API can perform: fourteen of the facade's thirty-seven members.
 *
 * `ZoneManagerFacade` is a `Pick` of thirty-seven methods, so every consumer that wanted two of
 * them saw all thirty-seven — including this one, which is the surface reachable from the network.
 * Narrowing it here makes the answer to "what can /api/v1 do to a zone?" a type rather than an
 * audit, and a new capability has to be added deliberately instead of arriving for free.
 */
export type ApiZoneOperations = Pick<
  ZoneManagerFacade,
  | 'getAllZoneStates'
  | 'getZoneState'
  | 'getRawQueue'
  | 'getGroupMembership'
  | 'speakerSourceOf'
  | 'stationOf'
  | 'getTransportCapabilities'
  | 'getAutoplay'
  | 'setAutoplay'
  | 'getOutputCapabilities'
  | 'getOutputSyncStatus'
  | 'handleCommand'
  | 'handoff'
  | 'playContent'
  | 'setPower'
  | 'powerOffImmediately'
  | 'setEqualizerBands'
  | 'setOutputLatency'
  | 'queue'
>;

/**
 * Everything the public API needs, and nothing else.
 *
 * `ApiHandler` takes 88 dependencies; this is where they are built. It used to be built inside
 * `HttpService`, which meant 286 of that class's 444 constructor lines were this one literal and
 * nothing said which of its 53 options the API surface actually used. Twenty-two of them, it
 * turns out — so that is what this file asks for.
 *
 * Only the wiring moved. Every lambda below is the one that was there.
 */
export type ApiSurfaceDeps = {
    /** The services' "yours" as one list, and what they put forward; the media server lists the same. */
    collection: CollectionService;
    discover: DiscoverService;
  zoneManager: ApiZoneOperations;
  audioAnalysis: AudioAnalysisService;
  configPort: ConfigPort;
  contentManager: ContentManager;
  audioManager: AudioManager;
  lineInActivationService: LineInActivationService;
  recentsManager: RecentsManager;
  /** What the house listened to; see `ListeningLog`. */
  listeningLog?: ListeningLog;
  favoritesManager: FavoritesManager;
  groupManager: GroupManagerReadPort & GroupManagerWritePort;
  sonnCorePeers: SonnCorePeerRegistry;
  /** Plays announcements into zones; see ApiHandlerDeps.playAlert. */
  alerts: AlertsPort;
  apiEventHub: ApiEventHub;
  /** Resolves which device a zone's output plays to; see ApiOutput.device. */
  resolveOutputDevice: (zoneId: number) => ApiOutput['device'] | undefined;
  /** Resolves a zone's volume cap, power-on level and step. */
  resolveVolumeLimits: (zoneId: number) => ApiVolumeLimits | undefined;
  /** Resolves the last confirmed and desired physical power state. */
  resolvePowerState: (zoneId: number) => ApiPowerState | null;
  /** Resolves which protocol a zone plays over; see ApiOutput. */
  resolveOutputProtocol: (zoneId: number) => string | null;
  waveforms: { get: (audiopath: string) => { buckets: number[]; durationMs: number | null } | null };
  /** Resolves the configured name of the service an audiopath belongs to. */
  resolveServiceLabel: (audiopath: string) => string | null;
  /** Names a configured line-in for `source.name`; see InputLabelLookup. */
  resolveInputLabel: (inputId: string) => string | null;
  resolveChanger?: (inputId: string) => ApiChanger | null;
  resolveDiscs?: (inputId: string) => ApiDisc[];
  resolveRecord?: (inputId: string) => ApiRecordPlayer | null;
  resolveInputSignal?: (inputId: string) => boolean | null;
  resolveRecords?: (inputId: string) => ApiRecord[];
  setRecordEdition?: (inputId: string, recordId: string, edition: string | null) => Promise<boolean>;
  resolveBalance?: (inputId: string) => ApiInputBalance | null;
  /** A record of a turntable with the sides its songs are on, as far as they are known. */
  withSides?: (inputId: string, record: ApiRecord) => ApiRecord;
  /** What a zone is streaming, for `format`; see toApiAudioFormat. */
  resolveStreamFormat: (zoneId: number) => ApiAudioFormat | null;
  /** This run of playback's counters, for `session`; see ZoneSessionStats. */
  resolveZoneSession: (zoneId: number) => ApiZoneSession | null;
  serverVersion: string;
  /** Whether the server is serving yet, for /health and /ready. */
  lifecycle: ServerLifecycle;
};

/**
 * The three services the API surface owns rather than receives.
 *
 * They are constructed alongside it and read by its lambdas, so they are passed in separately:
 * a dependency this surface creates is not a dependency the caller has to know about.
 */
export type ApiSurfaceServices = {
  browse: BrowseService;
  about: AboutService;
  forNow?: ForNowService;
  destinations: DestinationService;
  signIn: SignInService;
};

export function createApiHandlerDeps(
  deps: ApiSurfaceDeps,
  services: ApiSurfaceServices,
): ApiHandlerDeps {
  /** Passes on whether a list changed, and has the collection read the lists again when it did. */
  const listChanged = (changed: boolean): boolean => {
    if (changed) {
      deps.collection.listsChanged();
    }
    return changed;
  };
  /** With `start` false a changer that stands still waits for a disc to be chosen. */
  const selectInput = (zoneId: number, inputId: string, start = true): boolean => {
    const input = deps.lineInActivationService.findLineInInput(inputId);
    if (!input) {
      return false;
    }
    // Pass the resolved name and icon: the service would otherwise look them up again,
    // and its no-signal fallback is aimed at the Loxone client rather than at us.
    deps.lineInActivationService.activateLineIn(zoneId, inputId, {
      title: input.name,
      iconType: input.iconType,
    }, { start });
    return true;
  };
  const playDisc = (zoneId: number, disc: number): boolean => {
    const inputId = parseLineInInputId(deps.zoneManager.getZoneState(zoneId)?.audiopath ?? '');
    return Boolean(inputId) && deps.lineInActivationService.hasDiscs(inputId!)
      && deps.lineInActivationService.sendCommandIfControllable(inputId!, 'disc', [String(disc)]);
  };
  /** The configured input a `uri` names: by its own id, as `source.id` reports it, or by its audiopath. */
  const lineInOf = (uri: string) =>
    deps.lineInActivationService.findLineInInput(parseLineInInputId(uri) ?? uri);
  /** A line-in is selected rather than queued; anything else plays. */
  const playContent = async (zoneId: number, uri: string): Promise<void> => {
    const input = lineInOf(uri);
    if (!input || !selectInput(zoneId, input.id)) {
      // 'api' as the type, so anything keying on how playback started can tell this
      // apart from a Loxone tap or a favourite.
      await deps.zoneManager.playContent(zoneId, resolveUriFromRef(uri), 'api');
    }
  };
  /**
   * The music a join without a room goes to, as the join button of a B&O speaker does: the group
   * that plays, is not this room's own and can take it, and of several the one whose run of
   * playback began last. Null when there is no such music.
   */
  const membership = (zoneId: number): ApiGroup | null => deps.zoneManager.getGroupMembership(zoneId);
  const playingElsewhere = (zoneId: number): number | null => {
    const own = membership(zoneId)?.id;
    let best: { zoneId: number; startedAt: number } | null = null;
    for (const state of deps.zoneManager.getAllZoneStates()) {
      if (state.id === zoneId || state.mode !== 'play') continue;
      const group = membership(state.id);
      if (group && group.id === own) continue;
      // The speakers' own groups are theirs to join.
      if (group?.kind === 'speaker') continue;
      const startedAt = startedAtOf(group?.origin ?? state.id);
      if (!best || startedAt > best.startedAt) {
        best = { zoneId: state.id, startedAt };
      }
    }
    return best?.zoneId ?? null;
  };
  const startedAtOf = (zoneId: number): number => deps.resolveZoneSession(zoneId)?.startedAt ?? 0;
  /** The room of `members` whose music a new group takes: the one that plays, of several the latest. */
  const originOf = (members: readonly number[]): number => {
    const playing = members.filter((id) => deps.zoneManager.getZoneState(id)?.mode === 'play');
    if (!playing.length) return members[0]!;
    return playing.reduce((best, id) => (startedAtOf(id) > startedAtOf(best) ? id : best));
  };
  /** Every group once, from the zones: made here, fixed, and the speakers' own. */
  const allGroups = (): ApiGroup[] => {
    const seen = new Map<string, ApiGroup>();
    for (const state of deps.zoneManager.getAllZoneStates()) {
      const group = membership(state.id);
      if (group && !seen.has(group.id)) seen.set(group.id, group);
    }
    return [...seen.values()];
  };
  const groupById = (id: string): ApiGroup | null => allGroups().find((group) => group.id === id) ?? null;
  const asIs = (zoneId: number, rejected: ApiGroupResult['rejected'] = []): ApiGroupChange => ({
    ok: true,
    result: { group: membership(zoneId), rejected },
  });
  const toGroupChange = (zoneId: number, result: GroupMembershipResult): ApiGroupChange =>
    result.ok
      ? asIs(zoneId)
      : {
          ok: false,
          error: result.reason === 'not-joined' || result.reason === 'not-left' ? 'group-failed' : result.reason,
        };
  return {
    eventHub: deps.apiEventHub,
    getAllZoneStates: () => deps.zoneManager.getAllZoneStates(),
    getZoneState: (zoneId) => deps.zoneManager.getZoneState(zoneId),
    handleCommand: (zoneId, command, payload) =>
      deps.zoneManager.handleCommand(zoneId, command, payload),
    setPower: (zoneId, signal) => deps.zoneManager.setPower(zoneId, signal),
    powerOffImmediately: (zoneId) => deps.zoneManager.powerOffImmediately(zoneId),
    getOutputCapabilities: (zoneId) =>
      deps.zoneManager.getOutputCapabilities(zoneId) as ApiOutputCapabilities | null,
    getOutputSync: (zoneId) => deps.zoneManager.getOutputSyncStatus(zoneId),
    getWaveform: (audiopath) => deps.waveforms.get(audiopath),
    getGroup: (zoneId) => deps.zoneManager.getGroupMembership(zoneId),
    getSpeakerSource: (zoneId) => deps.zoneManager.speakerSourceOf(zoneId),
    getTransport: (zoneId) => deps.zoneManager.getTransportCapabilities(zoneId),
    getAutoplay: (zoneId) => deps.zoneManager.getAutoplay(zoneId),
    setAutoplay: (zoneId, enabled) => deps.zoneManager.setAutoplay(zoneId, enabled),
    // The same setter the admin route uses, so both transports write the config identically.
    setOutputDelay: (zoneId, delayMs, clientId) =>
      setOutputDelayMs(
        {
          configPort: deps.configPort,
          setOutputLatency: (id, ms, target) =>
            deps.zoneManager.setOutputLatency(id, ms, target),
        },
        zoneId,
        delayMs,
        clientId,
      ),
    getAudioAnalysisFormat: (zoneId) => {
      const output = deps.resolveStreamFormat(zoneId)?.output;
      return output
        ? { sampleRate: output.sampleRate, channels: output.channels, bitDepth: output.bitDepth ?? 16 }
        : null;
    },
    subscribeAudioAnalysis: (
      zoneId: number,
      analysisOptions: AudioAnalysisSubscription,
      listener: (event: AudioAnalysisEvent) => void,
    ) => deps.audioAnalysis.subscribe(zoneId, analysisOptions, listener),
    resetAudioAnalysis: (zoneId: number) => deps.audioAnalysis.reset(zoneId),
    // Accepts a browse id as well as a raw audiopath: browse hands out ids, and the guide
    // promises they round-trip into play.
    playContent,
    getOutputDevice: (zoneId) => deps.resolveOutputDevice(zoneId),
    getVolumeLimits: (zoneId) => deps.resolveVolumeLimits(zoneId),
    getPowerState: (zoneId) => deps.resolvePowerState(zoneId),
    getOutputProtocol: (zoneId) => deps.resolveOutputProtocol(zoneId),
    getHealth: () =>
      buildHealthReport({
        lifecycle: deps.lifecycle.snapshot(),
        version: deps.serverVersion,
        zones: deps.zoneManager.getAllZoneStates().map((state) => {
          // A zone has one session but a session can encode several profiles, so fold
          // them into the worst case: any profile failing means this zone is failing.
          const stats = deps.audioManager.getStreamStats(deps.audioManager.keyOfRoom(state.id));
          return {
            id: state.id,
            name: state.name,
            restarts: stats.reduce((worst, entry) => Math.max(worst, entry.restarts), 0),
            lastError: stats.find((entry) => entry.lastError)?.lastError ?? null,
          };
        }),
        loxone: loxoneHealthInputs(deps.configPort.getConfig()?.system?.audioserver),
      }),
    getLifecycle: () => deps.lifecycle.snapshot(),
    listDestinations: (clientId) => services.destinations.list(clientId),
    getLocalDestinationOwner: (zoneId) => services.destinations.ownerOf(zoneId),
    registerLocalDestination: (opts) => services.destinations.registerLocal(opts),
    removeLocalDestination: (id) => services.destinations.removeLocal(id),
    listServices: () => services.browse.listServices(),
    browse: (id, start, limit) => services.browse.browse(id, start, limit),
    describeItem: (id) => services.browse.describeItem(id),
    describeAbout: (id) => services.about.describeAbout(id),
    describeRecordAbout: (album, artist) => services.about.describeRecord(album, artist),
    search: (request) => services.browse.search(request),
    collection: {
      describe: () => deps.collection.describe(),
      list: (request) => deps.collection.list(request),
      refresh: () => deps.collection.refresh(),
    },
    discover: {
      describe: (request) => deps.discover.describe(request),
    },
    signIn: {
      session: (req) => services.signIn.session(req),
      signIn: (req, body) => services.signIn.signIn(req, body),
      signOut: (req) => services.signIn.signOut(req),
    },
    listPlaylists: async (start, limit) => {
      const page = await deps.contentManager.listLocalPlaylists(start, limit);
      return { items: page.items.map(toApiPlaylist), total: page.total };
    },
    createPlaylist: async (name) => {
      const playlist = toApiPlaylist(deps.contentManager.createLocalPlaylist(name));
      deps.collection.listsChanged();
      return playlist;
    },
    renamePlaylist: async (id, name) => {
      const playlist = deps.contentManager.renameLocalPlaylist(Number(id), name);
      if (playlist) {
        deps.collection.listsChanged();
      }
      return playlist ? toApiPlaylist(playlist) : null;
    },
    deletePlaylist: async (id) => listChanged(deps.contentManager.deleteLocalPlaylist(Number(id))),
    addPlaylistItem: async (id, itemId) => {
      const uri = resolveUriFromRef(itemId);
      if ((await deps.contentManager.addItemsToLocalPlaylist(Number(id), uri)) > 0) {
        return listChanged(true);
      }
      // Not the library's own: what playing it would queue, kept the way it would be queued.
      const tracks = await deps.zoneManager.queue.tracksFor(uri);
      return listChanged(
        deps.contentManager.addTracksToLocalPlaylist(
          Number(id),
          tracks.map((track) => ({
            audiopath: track.audiopath,
            title: track.title,
            artist: track.artist,
            album: track.album,
            duration: track.duration > 0 ? track.duration : undefined,
            coverUrl: track.coverurl || undefined,
            user: track.user && track.user !== 'nouser' ? track.user : undefined,
          })),
        ) > 0,
      );
    },
    removePlaylistItem: async (id, position) =>
      listChanged(deps.contentManager.removeLocalPlaylistItem(Number(id), position)),
    movePlaylistItem: async (id, from, to) =>
      listChanged(deps.contentManager.moveLocalPlaylistItem(Number(id), from, to)),
    getInputs: () => {
      // listLineInInputs resolves ids/names/icons; controllable and metadataEnabled are
      // config flags it does not carry, so they are joined back on by id here.
      const configured = deps.configPort.getConfig()?.inputs?.lineIn?.inputs ?? [];
      return deps.lineInActivationService.listLineInInputs().map((input) => {
        const record = configured.find(
          (entry) => typeof entry?.id === 'string' && entry.id.trim() === input.id,
        );
        return toApiInput({
          id: input.id,
          name: input.name,
          iconType: input.iconType,
          controllable: record?.controllable,
          type: deps.lineInActivationService.typeOf(input.id),
          commands: deps.lineInActivationService.commandsOf(input.id),
          metadataEnabled: record?.metadataEnabled,
          signal: deps.resolveInputSignal?.(input.id) ?? null,
        });
      });
    },
    selectInput: (zoneId, inputId) => selectInput(zoneId, inputId, false),
    playDisc,
    playAlert: async (request) => {
      if (!deps.zoneManager.getZoneState(request.zoneId)) {
        return null;
      }
      // handleGroupedAlert covers the single-zone case too: it takes the leader plus the
      // full target list, and one zone is simply a group of one.
      return deps.alerts.handleGroupedAlert(
        request.zoneId,
        request.type,
        request.action,
        request.zones,
        request.text,
        request.language,
        request.volume,
      );
    },
    getZoneCover: (zoneId, targetSize) => {
      const session = deps.audioManager.getSession(deps.audioManager.keyOfRoom(zoneId));
      // Inline bytes win: embedded artwork has no url to hand out.
      if (session?.cover) {
        return session.cover;
      }
      const state = deps.zoneManager.getZoneState(zoneId);
      const source = state?.coverurl?.trim() || '';
      if (!source) {
        return null;
      }
      // Ask the provider for the requested size where it supports variants; otherwise
      // this returns the url unchanged.
      const sized = resizeCoverUrl(source, targetSize);
      return source.includes('tunein.com') ? resizeTuneInCoverUrl(sized, targetSize) : sized;
    },
    getQueue: (zoneId, start, limit) => {
      if (!deps.zoneManager.getZoneState(zoneId)) {
        return null;
      }
      return toApiQueue(zoneId, deps.zoneManager.getRawQueue(zoneId, start, limit));
    },
    queueAppend: async (zoneId, uri) => {
      await deps.zoneManager.queue.appendUri(zoneId, resolveUriFromRef(uri));
    },
    queueInsertNext: async (zoneId, uri) => {
      await deps.zoneManager.queue.insertUriAfterCurrent(zoneId, resolveUriFromRef(uri));
    },
    queuePlay: (zoneId, itemId) => {
      if (!deps.zoneManager.queue.seekInQueue(zoneId, itemId)) {
        return false;
      }
      deps.zoneManager.handleCommand(zoneId, 'queueplaycurrent');
      return true;
    },
    queueMove: (zoneId, itemId, beforeId) =>
      deps.zoneManager.queue.moveBeforeUniqueId(zoneId, itemId, beforeId ?? 'end'),
    queueRemove: (zoneId, itemId) => deps.zoneManager.queue.removeByUniqueId(zoneId, itemId),
    queueClear: (zoneId) => deps.zoneManager.queue.clear(zoneId),
    queueUndo: (zoneId) => deps.zoneManager.queue.undo(zoneId),
    handoff: (sourceId, targetId) => deps.zoneManager.handoff(sourceId, targetId),
    listAudioServers: () => buildPublicAudioServersList(deps.configPort, deps.sonnCorePeers),
    getFavorites: async (zoneId, start, limit) => {
      if (!deps.zoneManager.getZoneState(zoneId)) {
        return null;
      }
      return toApiFavorites(
        zoneId,
        await deps.favoritesManager.get(zoneId, start, limit),
        deps.contentManager.getBridgeRegistry(),
      );
    },
    addFavorite: async (zoneId, name, uri) => {
      // A browse row hands out an opaque ref, and the guide promises it works anywhere a
      // `uri` is taken. Store the audiopath it means, exactly as `play` does: an unresolved
      // ref has no metadata to look up and cannot be played back later either.
      // A line-in is kept under its own name: a song recognized on it is not what plays next time.
      const input = lineInOf(uri);
      const created = input
        ? await deps.favoritesManager.add(zoneId, input.name, `linein:${input.id}`)
        : await deps.favoritesManager.add(zoneId, name, resolveUriFromRef(uri));
      return {
        id: created.id,
        name: created.name || created.title || '',
        artist: created.artist ?? '',
        album: created.album ?? '',
        source: input?.id ?? created.audiopath ?? '',
        coverUrl: created.coverurl ?? '',
      };
    },
    renameFavorite: async (zoneId, id, name) => {
      await deps.favoritesManager.setName(zoneId, id, name);
    },
    removeFavorite: async (zoneId, id) => {
      await deps.favoritesManager.remove(zoneId, id);
    },
    reorderFavorites: async (zoneId, ids) => {
      await deps.favoritesManager.reorder(zoneId, ids);
    },
    playFavorite: async (zoneId, id) => {
      const uri = await deps.favoritesManager.getAudiopathForFavorite(zoneId, id);
      if (!uri) {
        return false;
      }
      // Resolve on the way out too, so favourites stored as a browse ref before that was
      // fixed still play instead of being handed to the queue as gibberish.
      await playContent(zoneId, uri);
      return true;
    },
    getRecents: async (zoneId, start, limit) => {
      if (!deps.zoneManager.getZoneState(zoneId)) {
        return null;
      }
      return toApiRecents(
        zoneId,
        await deps.recentsManager.get(zoneId),
        start,
        limit,
        deps.contentManager.getBridgeRegistry(),
        deps.zoneManager.getZoneState(zoneId)?.name ?? '',
      );
    },
    getGroups: () => allGroups(),
    getGroupById: (id) => groupById(id),
    createGroup: (members, requestedOrigin) => {
      const known = [...new Set(members)].filter((id) => deps.zoneManager.getZoneState(id));
      const origin = requestedOrigin ?? (known.length ? originOf(known) : members[0]!);
      if (!deps.zoneManager.getZoneState(origin)) {
        return { ok: false, error: 'zone-not-found' };
      }
      if (membership(origin)?.kind === 'speaker') {
        return { ok: false, error: 'speaker-group' };
      }
      const rejected: ApiGroupResult['rejected'] = [];
      const accepted: number[] = [];
      for (const id of new Set(members)) {
        if (id === origin) continue;
        if (!deps.zoneManager.getZoneState(id)) {
          rejected.push({ id, reason: 'zone-not-found' });
        } else if (membership(id)?.kind === 'speaker') {
          rejected.push({ id, reason: 'speaker-group' });
        } else {
          accepted.push(id);
        }
      }
      // Nobody could come: the origin's group stays as it was, and the answer says why.
      if (accepted.length) {
        deps.groupManager.upsert({ leader: origin, members: [origin, ...accepted], source: 'manual' });
      }
      return asIs(origin, rejected);
    },
    dissolveGroup: (id) => {
      const group = groupById(id);
      if (!group) return { ok: false, error: 'group-not-found' };
      if (group.kind === 'fixed') return { ok: false, error: 'fixed-group' };
      if (group.kind === 'speaker') return { ok: false, error: 'speaker-group' };
      deps.groupManager.removeGroup(group.id);
      return asIs(group.origin);
    },
    stopGroup: (id) => {
      const group = groupById(id);
      if (!group) return { ok: false, error: 'group-not-found' };
      // A stop in one room takes that room out; a stop sent to every room of the group, as the
      // Loxone app's grouped stop is, stops its music and leaves the rooms together.
      for (const zoneId of group.members) {
        deps.zoneManager.handleCommand(zoneId, 'stop', undefined, { groupedTargets: group.members });
      }
      return asIs(group.origin);
    },
    setGroupVolume: (id, level) => {
      const group = groupById(id);
      if (!group) return { ok: false, error: 'group-not-found' };
      if (group.kind === 'speaker') return { ok: false, error: 'speaker-group' };
      const target = 'volume' in level ? level.volume : group.volume + level.delta;
      deps.groupManager.setGroupVolume(group.id, Math.max(0, Math.min(100, Math.round(target))));
      return asIs(group.origin);
    },
    joinGroup: (zoneId, targetId) => {
      if (!deps.zoneManager.getZoneState(zoneId)) {
        return { ok: false, error: 'zone-not-found' };
      }
      if (membership(zoneId)?.kind === 'speaker') {
        return { ok: false, error: 'speaker-group' };
      }
      let target = targetId;
      if (target === null) {
        target = playingElsewhere(zoneId);
        if (target === null) {
          // Already in the only music there is: nothing to join, and nothing wrong.
          const own = membership(zoneId);
          if (own && deps.zoneManager.getZoneState(zoneId)?.mode === 'play') {
            return asIs(zoneId);
          }
          return { ok: false, error: 'nothing-playing' };
        }
      } else if (!deps.zoneManager.getZoneState(target)) {
        return { ok: false, error: 'target-not-found' };
      }
      const theirs = membership(target);
      if (theirs?.kind === 'speaker') {
        return { ok: false, error: 'speaker-group' };
      }
      return toGroupChange(zoneId, deps.groupManager.join(zoneId, target));
    },
    leaveGroup: (zoneId) => {
      if (!deps.zoneManager.getZoneState(zoneId)) {
        return { ok: false, error: 'zone-not-found' };
      }
      if (membership(zoneId)?.kind === 'speaker') {
        return { ok: false, error: 'speaker-group' };
      }
      return toGroupChange(zoneId, deps.groupManager.leave(zoneId));
    },
    ...(services.forNow ? { forNow: () => services.forNow!.describe() } : {}),
    ...(deps.listeningLog ? { listening: (period) => deps.listeningLog!.describe(period) } : {}),
    clearRecents: async (zoneId) => {
      await deps.recentsManager.clear(zoneId);
    },
    getServiceLabel: (audiopath) => deps.resolveServiceLabel(audiopath),
    getInputLabel: (inputId) => deps.resolveInputLabel(inputId),
    getChanger: (inputId) => deps.resolveChanger?.(inputId) ?? null,
    getDiscs: (inputId) => deps.resolveDiscs?.(inputId) ?? [],
    getRecord: (inputId) => deps.resolveRecord?.(inputId) ?? null,
    getBalance: (inputId) => deps.resolveBalance?.(inputId) ?? null,
    setRecordEdition: async (inputId, recordId, edition) => (await deps.setRecordEdition?.(inputId, recordId, edition)) ?? false,
    getStation: (zoneId) => deps.zoneManager.stationOf(zoneId),
    getRecords: (inputId) =>
      (deps.resolveRecords?.(inputId) ?? []).map((found) => {
        const record = deps.withSides?.(inputId, found) ?? found;
        const itemId = services.browse.appleAlbumId(record.id);
        return itemId ? { ...record, itemId } : record;
      }),
    getStreamFormat: (zoneId) => deps.resolveStreamFormat(zoneId),
    getZoneSession: (zoneId) => deps.resolveZoneSession(zoneId),
    getEqualizerBands: (zoneId) => {
      const zone = deps.configPort.getConfig().zones?.find((z) => z.id === zoneId);
      return zone ? [...getZoneEqualizerBands(zone)] : null;
    },
    setEqualizerBands: async (zoneId, bands) => {
      const updated = await deps.zoneManager.setEqualizerBands(zoneId, bands);
      return updated ? [...updated.bands] : null;
    },
    serverVersion: deps.serverVersion,
    startedAt: Date.now(),
  };
}
