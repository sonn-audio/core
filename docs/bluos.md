# BluOS players

How sonn core follows and controls a BluOS player (Bluesound, NAD, …) as a zone, through the
player's own HTTP API. Written for whoever has to answer "what does sonn send to the player, when,
and why not more".

- **Source:** *BluOS Custom Integration API*, version 1.7. Section numbers in the code refer to it.
- **Observed on:** a NAD M10 V3, firmware 4.18.26, standalone. `tests/bluosFixtures.ts` holds its
  replies, sanitised (documentation addresses, MAC and names). Behaviour the document does not
  state, or states wrongly, is listed under [What the player does](#what-the-player-does).

## Pieces

| Where | What |
|---|---|
| `src/shared/bluos/bluosStatus.ts`, `bluosXml.ts` | `/Status`, `/SyncStatus`, `/Presets` and a volume command's reply parsed into typed readings; transport capabilities derived from them |
| `src/shared/bluos/bluosReadClient.ts` | Reads only `/Status`, `/SyncStatus` and `/Presets`, each with an allow-list of parameters; no redirects followed |
| `src/shared/bluos/bluosStatusMonitor.ts` | One long poll on `/Status` per player; `/SyncStatus` when `syncStat` changes; back-off while unreachable; an immediate read on request |
| `src/shared/bluos/bluosCommands.ts` | `planBluOsCommand`: an intent and the last reading → a request, a no-op, or a refusal with its reason |
| `src/shared/bluos/bluosCommandClient.ts` | Sends a plan, only in `live` mode, only a request on its own allow-list with validated values |
| `src/shared/bluos/bluosOwnStream.ts` | sonn's stream URL for the zone, how it is recognised in `/Status`, the link from the output to the controller |
| `src/application/zones/state/BluOsStateController.ts` | The zone's state controller: follows the player, routes the zone's commands, holds the one command queue |
| `src/application/zones/state/bluos/` | Pure helpers: who has the player, command routing, `/Status` → zone state, preset play |
| `src/adapters/outputs/bluos/` | The `bluos` output, and discovery (mDNS `_musc._tcp`, or one typed address) |
| `src/adapters/content/providers/bluos/` | The players' presets as a folder of the Loxone app's radio menu |

## Setting up a zone

The zone gets a `bluos` output: `host` (required: a host name or an address, without the port),
`port` (default 11000), `commands`, `maxVolume` (1–100; empty or 0: none of the output's own, the
zone's maximum still applies). A `host` that is no host name or address (one typed with its port,
a URL) is logged once and the player is not followed. Saving it sets the zone's state controller
to `bluos`, and leaving it resets it: the output and the controller work only together. `commands`
decides whether anything reaches the player:

- `live` (default): requests are sent;
- `dry-run`: every request the zone would send is logged, not sent;
- `disabled`: the zone shows what the player plays and sends it nothing.

A value that is none of these sends nothing, as `disabled` does: a typo must not reach the player.
The admin UI offers the three as a list.

`GET /admin/api/transports/bluos/devices` lists the players found over mDNS, for the output
picker; with `?host=` (and `port`), it reads that one address with a single `/SyncStatus`. A
`host` typed with its port, or a `port` without a `host`, is answered `400` rather than "no player
there". A player's id carries its MAC when it gives one, as a Sonos player's UDN does.

## Who has the player

Derived from the last `/Status` every time it is needed (`deriveBluOsOwner`); nothing is stored,
so it cannot drift from the player.

| Owner | Reading | What plays is decided by |
|---|---|---|
| `offline` | none: not read yet, the player stopped answering, or a command just failed to reach it | nobody: nothing is sent |
| `idle` | stopped, no service, no title | nobody |
| `external` | anything that is not sonn's stream: AirPlay, Spotify Connect, the BluOS app, a preset, an input | the player |
| `sonn` | the player plays this zone's stream on sonn's address | sonn |

Leaving `sonn` for `external` is a takeover: the zone yields as it does for Sonos, and sonn's queue
is held. For 8 s after sonn's own `/Play?url=` or `/Stop`, a reading that is not sonn's stream is
taken as the consequence of that command, not as a takeover.

## Commands

`routeBluOsZoneCommand` decides first; each forwarded intent is then planned against the latest
reading, which can still turn it into a no-op or a refusal.

| Zone command | `external` / `idle` | `offline` | `sonn` |
|---|---|---|---|
| `play`, `resume` | `/Play` from pause. Idle or stopped, there is nothing `/Play` can resume: sonn's queue plays on the player, in place of a stopped session | dropped | sonn's playback |
| `pause` | `/Pause` (no-op when paused or stopped) | dropped | sonn's playback |
| `stop`, `off` | `/Pause`: `/Stop` would end an AirPlay session for good | dropped | sonn's playback |
| `position` | `/Play?seek=` when the player reports `canSeek` and a length | dropped | sonn's playback |
| `next`, `previous` | `/Skip`, `/Back` for the play queue; the reading's `/Action` URL for a stream | dropped | sonn's playback |
| `shuffle`, `repeat` | play queue only; a toggle is resolved from the reading | dropped | sonn's playback |
| `volume`, `volume_set` | `/Volume?level=`, on the zone's grid, capped at the maximum; a `volume` step (not `volume_set`) on a paused player also resumes it | dropped | `/Volume?level=`, never a resume (see below) |
| `mute` | `/Volume?mute=1\|0`; a toggle is resolved from the reading | dropped | `/Volume?mute=` |

A command for the player is always handled by the controller, even when nothing is sent: handed
back, it would reach sonn's own playback and could start sonn's queue on top of the player's
session (#451). sonn's playback gets only what is its own: the transport of sonn's stream (the
`sonn` column), *play* on a player with nothing to resume, an item of sonn's queue picked to
play, and unknown commands.

Commands queue one behind the other, one queue per player, and each is routed again when its turn
comes: one that finds the player changed meanwhile (another source, sonn's stream gone) is dropped
and logged. A command that cannot reach the player (a network error or a timeout) makes the
reading doubtful: the commands behind it are dropped, and the player is read again at once.

A volume step on sonn's own stream, paused or at rest after sonn's stop, only moves the level. On
another zone, the Loxone app's volume buttons and a T5 single click also start a paused zone
(#381); on a BluOS zone they do not start sonn's music, as on a BeoLink zone: the volume goes to
the player while sonn has a session there.

## sonn's own stream on the player

With commands `live`, music started for the zone in sonn plays on the player. The output sends
nothing itself; it asks the zone's controller (`BluOsZonePlayback`), so there is one command queue
and one reading per player.

- `play()`: `/Play?url=` with the zone's FLAC stream, at the source's rate and depth (16/24 bit,
  44.1–192 kHz). It replaces what the player plays, and resolves once a reading shows the URL
  (10 s at most). It rejects when commands are not `live`, for an alert, and for any URL that is
  not this zone's stream on sonn's address.
- `pause()`, `resume()`, `stop()`: `/Pause`, `/Play`, `/Stop`, only while the player is on sonn's
  stream; `resume()` on an idle player hands it sonn's stream again. A session of the player's
  own is never paused or ended from sonn. `stop()` is required:
  the player reconnects to an ended stream until it is stopped.
- No `setVolume()`: the room keeps its level when sonn starts (`keepsPlayerVolumeAtStart`); volume
  and mute go to the player through the controller, whoever plays. sonn's stream stays at full
  scale.
- ICY metadata, for the player's display: the title, `icy-name` from the zone's station line, and
  the cover as `StreamUrl` (`icyArtwork`, `icyStationName` in `HttpPreferences`).
- After sonn's stop the player shows its own stopped play queue; the zone stays sonn's, at rest,
  until the player plays something of its own.
- While the player cannot be read during a session of sonn's, the zone keeps showing what sonn
  plays, as a Sonos zone does, rather than "Output unavailable"; commands are still dropped.
- A player left on sonn's stream with no sonn session behind it is sent one `/Stop` after 5 s,
  since it would otherwise reconnect for ever. It is the only request sent without a command. It
  happens when sonn starts again after it stopped while playing there (in between, the player
  keeps retrying the stream), and after the zone's settings are saved: the zone's controller is
  stopped before its output, so the output's own `/Stop` no longer reaches the player.

## The player's presets (its favourites)

**Unusual for sonn, on purpose.** Here sonn lists favourites kept *on a player*, and the player
plays them itself. Everywhere else sonn lists an account's favourites (TuneIn presets, TIDAL,
Spotify) and plays them in its own queue and engine; no other output's favourites are read, not
even a Sonos speaker's.

The reason is Airable. A BluOS player's built-in radio (`Airable` in its `/Status`, *Radio* in the
BluOS app) is Airable's catalogue, which sonn has no provider for. A station the owner keeps as a
preset can therefore only be played by the player, and listing the presets is what puts those
stations in Loxone's radio menu.

- The presets of the players sonn follows (commands `live`) appear as a folder of the Loxone app's
  radio menu, read from the player each time it is opened: one player's presets straight away,
  several players one folder each. Only the Loxone app lists them: a preset plays on its own
  player only, so the radio list that BeoRemote shares between zones, and DLNA, Subsonic and
  `/api/v1` (no zone to play on), do not get them. The entry carries the BluOS logo
  (`public/assets/icons/bluos-logo.png`: the mark as bluos.io publishes it, on a white tile so
  that it shows on a dark list).
- A row's audiopath is `bluos:preset:<zone>:<n>`; playing it sends `/Preset?id=<n>` to that zone's
  player, through its controller. It never enters sonn's queue or audio engine: to sonn, the zone
  then plays a source of the player's own, as if it had been chosen in the BluOS app. A preset of
  another zone's player is refused.
- A preset's own URL can carry service account identifiers and is never put in a row. A preset
  numbered outside 1–9999 (what `/Preset?id=` takes) gets no row.

## Rules that hold everywhere

- **Every BluOS request is an HTTP GET, including those that change state.** The read client
  sends `/Status`, `/SyncStatus` and `/Presets` only, with listed parameters: `/Volume` is left out
  because with a parameter it sets the level, `/Browse` because its keys are paths the player
  resolves, `/Settings` because the same resource writes settings. The command client sends only
  what is on its allow-list — `/Play`, `/Pause`, `/Stop`, `/Skip`, `/Back`, `/Shuffle`, `/Repeat`,
  `/Volume`, `/Preset`, and an `/Action` URL the player itself handed out — each with validated
  values: no queue edits, no grouping, no toggles, no `tell_slaves`.
- Nothing is sent when the controller starts, reconnects or stops, except the one `/Stop` for a
  stream of sonn's left on the player, and nothing is replayed after a reconnection: a command
  given while the player is unreachable is dropped.
- The volume is never set above the lower of the output's and the zone's maximum, and a step up
  never lowers a level set higher elsewhere. No start volume and no clamp are pushed to the player.
- Long polling as the API asks: one request per resource per second at most, `timeout=100`, 30 s
  between reads when a reply carries no etag. A player that stops answering is tried again after
  a growing pause, about 15 s at most.
- Errors raised by the BluOS clients name the request's path and, for a network error, its code
  (`/Status failed (ECONNREFUSED)`), not the player's address; the MAC is never logged. A reply
  larger than 2 MiB is refused, and its reading stopped there.

## What the player does

Seen on the M10 (firmware 4.18.26), where the document is silent or wrong:

- `/Volume?mute=1` mutes and `mute=0` unmutes, as sections 3.4 and 3.5 say; the table in 3.1 has
  it backwards. Both answer with the whole `<volume>` element.
- `/Play` resumes from pause only; from stop it answers `<state>stop</state>` and does nothing.
- `/Stop` ends an AirPlay session: no service, no title, no `streamUrl` afterwards.
- Between two AirPlay tracks, for about ten seconds: `pause`, a blank title and a length of 20 s.
- A live programme sent over AirPlay can report `secs` 0 for minutes; the zone then counts the
  time itself.
- A `/Play?url=` stream: `service` `http`, the URL as given in `streamUrl`; chunked FLAC up to
  24/192 plays; `/Pause` keeps the connection and `/Play` resumes it. A URL answering 404 stays
  `connecting`, retried, until `/Stop`.
- ICY: `icy-name` is the first line (sonn's default `sonn-core` is not shown), `StreamTitle` the
  second. `StreamUrl` becomes the artwork only when the URL ends like an image file (`.jpg`,
  `.png`; a `#.jpg` fragment is enough and is not sent when fetching), and a new one is followed
  within about two seconds.
- `/Preset?id=` plays the station within about a second.

## Not covered

- Groups: a player that is a secondary in a group is recognised (an address typed in the picker,
  and the controller's `/SyncStatus`; the mDNS list does not mark it) and logged, nothing more.
  The zone then shows the group, and its transport commands reach the whole group through the
  primary.
- Inputs (HDMI ARC, optical, …) are not told apart, and are not selected from sonn.
- A volume step does not start sonn's own paused music on a BluOS zone (see [Commands](#commands)).
- Alerts and TTS on a BluOS zone are refused: BluOS cannot resume the player's session afterwards.
- A pause made on the player itself while sonn plays is not reflected in sonn's session.
- Play-queue commands (`/Skip`, `/Back`, shuffle, repeat, seek) are tested against a stand-in only.

## Tests

`tests/bluosStatus`, `bluosReadClient`, `bluosStatusMonitor`, `bluosCommands`,
`bluosCommandClient`, `bluosOwnership`, `bluosStateController`, `bluosDiscovery`, `bluosAdmin`,
`bluosPresets` (`.test.ts`), and `audioStreamHandlerIcy.test.ts` for the ICY fields. The
controller's tests run against an HTTP stand-in that answers as the M10 did.
