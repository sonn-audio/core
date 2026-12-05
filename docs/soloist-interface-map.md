# Spotify Soloist — the outside of the binary

A map of what Soloist exposes to the process that runs it: its command line, the files it keeps,
its log lines, its exit codes and its WebSocket control channel. Written for whoever has to answer
"what did Soloist just tell us, and what can we ask it" while working on
`src/adapters/inputs/spotify/soloist`.

It covers the outside only. How Soloist authenticates, obtains audio and decodes it is not mapped
here and is not something this project looks into.

- **Build described:** 2.0.0.5 for linux/aarch64, published 2026-12-04, compared against
  1.3.10.51 (fetched 2026-11-07). Section 7 lists what changed between the two. Measurements
  quoted from the code were taken on 1.3.7.x and 1.3.8.x, as noted where they appear.
- **Measured on 2.0.0.5, offline:** the help output, every startup failure and its exit code,
  the files a fresh data directory gets, the frame each `ctl` command sends, and what the daemon
  answers before login. Done in a container without network and with a placeholder key, so
  nothing that needs a signed-in session has been measured on 2.0: playback, events, and the
  answers to accepted commands.
- **Measured on 2.0.0.5, signed in:** on 2026-12-05, linux/x86_64, a Premium account. Pairing, a
  single-track run from start to its natural end, and a pause and resume within a run, read from
  this server's log. Then, in a local container (linux/aarch64) paired with the same account:
  every control command and event in single-track and Connect mode, the error messages,
  `soloist ctl`, each quality value under `-v`, and the single-track failure paths.
- **Changelog:** every release archive carries a `CHANGELOG.md` next to the executable. Read it
  first when a new build arrives.
- **Official reference:** Spotify documents Soloist at
  <https://developer.spotify.com/documentation/soloist>. Its
  [WebSocket API](https://developer.spotify.com/documentation/soloist/reference/websocket-api),
  [command line](https://developer.spotify.com/documentation/soloist/reference/command-line) and
  [`soloist ctl`](https://developer.spotify.com/documentation/soloist/reference/soloist-ctl) pages
  are the contract; read them first. This map adds what they leave out and what this server
  measured. As read on 2026-12-05 they describe 1.3: `setup-api-key`, `--audio-device` and the
  2.0 single-track changes are not in them yet.
- **Sources, and how far to trust each:**
  - **documented** — stated in the official reference.
  - **measured** — behaviour this server relies on, observed on a running build and recorded in
    the code or in `data/soloist/*.log`.
  - **help text** — Soloist's own usage and message strings, read from the build with
    `strings -n 6`. They say what exists, not how it behaves.
  - **static** — read from the build's code by following which instructions refer to which
    strings (section 9). Limited to the option parser, the control-channel dispatcher and the
    preference keys. It shows what the code can accept or say, not what it then does.
  - **name only** — an identifier present in the build whose wire shape nobody has verified.
    Treat these as leads for a probe, never as a contract.
- **Probes:** `scripts/soloist-boundary-probe.ts`, `scripts/soloist-quality-probe.ts` and
  `scripts/soloist-volume-probe.ts` are how a "name only" entry becomes "measured".

## 1. Three ways to run it

| Mode | Flags | What it does | Used in |
| --- | --- | --- | --- |
| Connect device | none beyond the required ones | Advertises itself, waits to be picked in a Spotify app, plays what the app sends | `startPersistent` |
| Single track | `-s <uri>` | Plays one URI from stored credentials and exits when it ends. Advertises nothing | `startSingleTrack` |
| Pairing | `-p` | Advertises itself, stores the credentials of whoever picks it, exits | `startPairing` |

`--pair` and `--single-track` are mutually exclusive (help text). A single-track run needs a store
that was paired before (measured), and since 2.0 an account with Premium (changelog).

Two more entry points: the control client `soloist ctl <command>`, covered in section 6, and
since 1.4 `soloist setup-api-key [--data-dir <path>]`, which reads a key from stdin, saves it in
the data directory and exits.

## 2. Command line

All from the help text; the "Used" column says whether this server passes the flag.

| Flag | Meaning | Used |
| --- | --- | --- |
| `-k, --api-key <key>` | Developer API key. Since 1.4 optional: it overrides the key saved by `setup-api-key` for this run. Passed this way it is visible in the process table | yes |
| `-n, --device-name <name>` | Name shown in Spotify Connect. Required, also for a single-track run that never advertises it | yes |
| `-D, --data-dir <path>` | Identity, session and settings. Required where there is no platform default. Holds a lock: one process per directory | yes |
| `-C, --cache-dir <path>` | Audio cache. Required where there is no platform default | yes |
| `-z, --cache-size <MB>` | Cache limit. 0 means no limit and is the default; otherwise at least 100 | yes, 512 |
| `-w, --ws <addr>:<port>` | Enable the WebSocket API. Port 0 lets the OS choose and writes `<data-dir>/ws.port` | yes, explicit port |
| `-i, --initial-volume <n>` | 0–100, default 40 | yes, 100 |
| `-s, --single-track <uri>` | Play one playable Spotify URI and exit | yes |
| `-p, --pair` | Authenticate via Connect and exit | yes |
| `-d, --audio-device <device>` | Output device for the active audio driver. Since 1.4; `--pipewire-device` is deprecated and lost its `-d` | no |
| `-v, --verbose` | Show all logs | no |
| `-V, --version` | Print version and exit | yes, in `probeBinary` |
| `-h, --help` | Print help | no |

Notes that are measured:

- **Port 0 was unusable, and works on 2.0.** On 1.3.7.276 a daemon started with port 0 listened
  on the port it picked but published only `ws.addr`. On 2.0.0.5 it writes `ws.port` as well and
  `ctl status` finds it. This server still reserves a free port and names it.
- **Defaults for the directories:** `-D` resolves to `$STATE_DIRECTORY`, then
  `$XDG_DATA_HOME/soloist`, then `~/.local/share/soloist`; `-C` to `$CACHE_DIRECTORY`, then
  `$XDG_CACHE_HOME/soloist`, then `~/.cache/soloist`.
- **`-C` does not move everything.** With `-D /tmp/d -C /tmp/c` the verbose log reports
  `cache_path: /tmp/d/cache`, and a `cache/` directory appears under the data directory.
- **`-v` changes the line format**, see section 4. `VERSION_RE` in `soloistProcess.ts` is anchored
  to the start of a line and would not match a verbose first line.
- **Volume is a label.** Soloist applies no gain. It hands the level to the sound server, so
  `-i 100` only sets what the Spotify app shows. On 2.0, `set_volume 30` set the PulseAudio
  stream's volume to 30% and logged `volume changed to 30%`.
- **`-v` says what was delivered.** Each track logs `codec: flac` or `codec: vorbis`,
  `bitrate: <n> bits/s` (the step from the quality table in section 9) and
  `FileStreamer file average bitrate: <n>` (the file itself). Measured on 2.0.
- **Unknown options are not all refused.** An unknown short option stops the start with
  `Error: Unknown option: -x` and exit 1. Unknown long options (`--foo`, `--bogus=1`) and stray
  arguments are ignored and the run starts as usual (measured, 2.0). A mistyped long flag goes
  unnoticed.
- **Output goes to PulseAudio or PipeWire**, both loaded at run time (`libpulse.so.0`,
  `libpipewire-0.3.so.0`). This server points it at its own socket with `PULSE_SERVER`,
  `PULSE_CLIENTCONFIG` and `PIPEWIRE_RUNTIME_DIR`; see `pulseSoundCard.ts`.

Validation messages (help text; the single-track ones measured on 2.0, exit 1, the second for an
album or artist URI): `--api-key requires a nonempty key`, `--device-name is required`,
`--initial-volume must be 0-100`, `--cache-size must be 0 (no limit) or >= 100`,
`--ws requires <addr>:<port> (e.g. 127.0.0.1:9090)`,
`--single-track requires a valid playable Spotify URI`,
`--single-track requires a valid single playable Spotify URI`.

## 3. Files in the data directory

| Path | What it is | Source |
| --- | --- | --- |
| `.lock`, `soloist.pid` | One process per directory; a second refuses to start. A process ended with SIGKILL leaves no stale lock: the next start succeeds. `.lock` stays behind as an empty file after a clean stop; `soloist.pid` is removed | measured, 2.0 |
| `.device_id` | The device id reported on the `ready` line | measured, 2.0 |
| `credentials/api_key` | The key saved by `setup-api-key`. Since 1.4 | measured, 2.0 |
| `cache/` | Engine state that stays under the data directory whatever `-C` says | measured, 2.0 |
| `ws.addr`, `ws.port` | Where the WebSocket API listens. Removed on a clean stop. On 1.3.7 `ws.port` was missing when port 0 was asked for | measured |
| `settings/prefs` | Global `key=value` preferences, read at startup only | measured |
| `settings/Users/<account>-user/prefs` | Per-account preferences. Override the global file key by key; exist only after a sign-in. On 2.0 the sign-in itself writes `audio.gapless_migrated_to_ps=true`, `audio.crossfade_migrated_to_ps=true` and `audio.play_bitrate_non_metered_migrated=true` here | measured, 2.0 |
| `crashpad/` | Crash report database of the bundled crash handler | help text |

Preferences this server writes before every start (`applyPreferences`), because no flag or
command sets them:

| Key | Value | Effect |
| --- | --- | --- |
| `audio.play_bitrate_enumeration` | 1–5 | Quality on metered connections. What each value delivers is in section 9: 5 is lossless FLAC, 4 is a fixed 320 kbps, 0–3 and anything above 6 gave 160 kbps |
| `audio.play_bitrate_non_metered_enumeration` | 1–5 | Quality otherwise |
| `audio.play_bitrate_non_metered_migrated` | `true` | Without it the non-metered value is derived from the metered one and ours is ignored, silently |
| `audio.normalize_v2` | `true`/`false` | Loudness normalisation inside the decoder |
| `audio.crossfade_v2` | `false` | Crossfade. Kept off; this server mixes its own |
| `audio.crossfade.time_v2` | ms | Under one second disables crossfade rather than shortening it |
| `player.autoplay` | `false` | Written, not honoured: Soloist recommends on regardless |

## 4. Log lines

Format: `YYYY-MM-DD HH:MM:SS.mmm: <text>`. Soloist buffers stdout when it has no terminal, so
`runTracked` keeps the last 64 kB per run in `data/soloist/soloist-<zone>.log`.

With `-v` every line becomes `HH:MM:SS.mmm <level> [f:<line>] <text>`, without a date, with a
level letter (`I`, `E`) and with ANSI colour codes around errors. The lines below still appear,
among many engine lines. `Error:` lines carry no timestamp in either format.

### Lifecycle

| Line | Meaning | Source |
| --- | --- | --- |
| `soloist <version> build <epoch> (<yyyymmdd>) (<commit>) (<os>/<arch>)` | First line, also the output of `--version`. The epoch is the build time the 90 days count from | measured |
| `client expires in <n> days` | Days left on this build. A second form adds `, update to continue using it` | measured / help text |
| `api: websocket server listening on <addr>:<port>` | Control channel is up. Commands are still refused until login | measured |
| `ready, device_name=<name> device_id=<uuid>` | Advertising under this name | measured |
| `waiting for login — connect to "<name>" from your Spotify app` | The store holds no session. A daemon stays here forever; it does not fail | measured |
| `logged in as <username>` | Session established | measured |
| `became active device` | The account now plays on this device. In a single-track run it comes straight after login | measured, 2.0 |
| `no longer active device` | Another device took the account's playback. A single-track run can log it once, then `became active device` again, within a second of starting | measured, 2.0 |
| `volume changed to <n>%` | `set_volume` or the Spotify app changed the level | measured, 2.0 |
| `playing <uri> "<title>" by "<artist>" [m:ss / m:ss]` | Position and duration. Logged when playback starts or resumes, and every 10 s while it plays | measured, 2.0 |
| `paused <uri> "<title>" by "<artist>" [m:ss / m:ss]` | Playback paused at that position. The title is the track's full name, version suffix included | measured, 2.0 |
| `stopped` | A single-track run reached the end of its track, or was ended by `skip_next`. Followed by `shutting down` and exit 0. A run ended by `deactivate` goes straight to `shutting down` | measured, 2.0 |
| `restoring session` | A stored session is being used. Comes before `running` in a single-track run | measured, 2.0 |
| `running` | Main loop entered | measured |
| `shutting down`, `api: websocket server stopped` | Normal stop | measured |

In a single-track run the `ready` line carries the name given with `-n`, but the `device_id` of
the store, the same one its pairing run reported. A 2.0 run that plays to its end logs, in this
order: the version, `client expires in`, `api: websocket server listening`, `ready`,
`restoring session`, `running`, `logged in as`, `became active device`, `playing` lines, then
`stopped`, `shutting down`, `api: websocket server stopped` (measured).

### Pairing

| Line | Meaning | Source |
| --- | --- | --- |
| `cleared existing session before pairing` | `--pair` drops whatever the store held. Why pairing runs in a staging store | measured |
| `pairing mode - connect to "<name>" from your Spotify app` | Waiting to be picked | measured |
| `pairing complete, credentials stored` | Credentials are on disk | measured |
| `waiting for controller transfer to settle`, then `pairing settled` | The app's playback is handed back before exit | measured |
| `pairing: no controller transfer observed before timeout` | Exit path when the app never handed back | help text |

### Single-track failures

| Line | Meaning | Source |
| --- | --- | --- |
| `--single-track requires stored credentials — run with --pair first` | Store is unpaired; exits 1 at once | measured, 1.3.8.12 and 2.0 |
| `Single-track mode requires Spotify Premium.` | The stored account has no Premium playback. New in 2.0 | help text |
| `single-track: play failed (<n>)` | The play request was refused | help text |
| `single-track: player error (<n>)` | Player reported an error before the track sounded. `22` was seen on a track not available to the account, and `24` on the run started straight after it, for a track that played when picked on its own (#468) | measured for 22, 24 |
| `single-track: ignoring player error after start (<n>)` | Error after audio started; the run carries on | help text |
| `single-track: requested item did not start within 60 seconds` | Start timeout; exits 1. Seen for a track id that does not exist: no player error comes first, the run just waits | measured, 2.0 |
| `single-track: playback made no progress for 60 seconds` | Stall timeout; exits 1 | measured |
| `single-track: playback did not finish within expected duration plus 60 seconds` | Overrun timeout | help text |

### Startup failures

| Line | Meaning | Source |
| --- | --- | --- |
| `Error: another session is running for data directory "<path>".` then `Stop the running session before starting soloist again.` | Lock is held; exits 1 | measured |
| `Error: cannot lock data directory "<path>"` | Same outcome | measured |
| `Error: cannot create data directory "<path>": <reason>` / `cache directory`, then `Use --data-dir to specify a writable location.` | Path not writable | measured, 2.0 |
| `Error: --data-dir is required (no platform default available)` / `--cache-dir` | Flag missing. Not reached on Linux even with an empty environment: Soloist still finds a default | help text |
| `client expired, please update to a newer version. Exiting with exit code <n>` | Build is past 90 days | help text |
| `Error: API key setup is incomplete. Run soloist setup-api-key with the same --data-dir, or supply --api-key.` | No `-k` and no saved key in this data directory; exits 1. Since 1.4 | measured, 2.0 |
| `Error: cannot read API key. Supply one nonempty line without spaces (at most 4096 characters).` | `setup-api-key` got an empty line; exits 1 | measured, 2.0 |
| `login failed: make sure the API key is valid` | Restoring the stored session failed. Since 1.4. Logged for a wrong key, and also when the container has no network at all. The process does not exit: a daemon with a wrong key and a single-track run without network were both still running 20 s later | measured, 2.0 |
| `waiting for network` | No connectivity at start. Since 1.4. Not logged on 2.0 for a start without any network; that gave `login failed` instead | help text |

`soloistProcess.ts` turns five of these into a `SoloistRunFault`: `store_busy` (the lock lines),
`unpaired` (`waiting for login`, `requires stored credentials`), `login_failed`, `premium_required`
and `expired` (exit code 10). `login_failed` is the one that does not end the process, so a track
run listens for it and gives up at once rather than waiting out its start budget.

## 5. Exit codes

| Code | When | Source |
| --- | --- | --- |
| 0 | Single track played to its end; pairing completed; `setup-api-key` saved a key | measured, also on 2.0 for the first two |
| 0 | Stopped by SIGTERM or SIGINT, in any mode, after a clean `shutting down`. A pairing nobody completed exits 0 this way too. A single-track run ended by `skip_next` or `deactivate` exits 0 as well | measured, 2.0 |
| 1 | Every startup failure: missing or invalid flag, missing key, lock held, unpaired single-track store, unusable URI. Also the single-track stall timeout. The log line is the report | measured, 2.0 |
| 10 | Build expired | measured |
| 137 | SIGKILL, as the shell reports it; Node reports `code === null` with a signal | measured, 2.0 |

`soloist ctl` has its own codes (measured, 2.0):

| Code | When |
| --- | --- |
| 0 | `status` against a running daemon |
| 1 | Unknown command or bad arguments, for example `queue 0`: `error: queue limit must be a positive number` |
| 2 | No daemon for this data directory: `soloist: not running (no pid file at <path>)`, or `error: cannot determine websocket port` |
| 3 | The command was sent and refused or unanswered, for example `error: not logged in`, or an `error` frame such as `error: add_to_queue requires a valid Spotify track URI` |

The exit code alone never identifies a pairing result: a pairing told to stop exits the same way
as one that completed, so `soloistPairing.ts` checks the store.

## 6. WebSocket control channel

Plain WebSocket on the address given to `-w`, JSON text frames, no authentication of its own.
This server binds it to `127.0.0.1`.

### Commands

Frame: `{ "type": "command", "command": "<name>", ...arguments }`.

| Command | Arguments | Notes | Source |
| --- | --- | --- | --- |
| `play` | `uri` optional | With a URI plays it; without resumes. There is no `resume`. In a single-track run only the form without a URI is allowed | measured, 2.0 |
| `pause` | | | measured, 2.0 |
| `skip_next`, `skip_prev` | | In Connect mode they move through the queue. In a single-track run `skip_next` ends the run (exit 0) and `skip_prev` restarts the track, although neither `skip_prev` nor the queue is offered there | measured, 2.0 |
| `seek` | `position_ms` | On 1.3.8.12 refused with `seek_to_restricted` in the first ~300 ms of a track. On 2.0 a seek 30 ms after the start of a run and one 300 ms after a skip were both accepted | measured |
| `set_volume` | `volume` 0–100 | A label only, see section 2. Answered with `volume_changed`, then `command_result` | measured, 2.0 |
| `activate` | | Become the device the account plays on. Without it `play` goes to whichever device holds the session | measured, 2.0 |
| `deactivate` | | Give the account back. In Connect mode the state stays as it was (`paused`), with `is_active: false`. Since 2.0 it ends a single-track run, exit 0 | measured, 2.0 |
| `get_queue` | `limit` optional | Answered with a `queue_changed`. `ctl queue` sends `limit: 10` | measured, 2.0 |
| `get_state` | | Answered with `playback_state` | measured, 2.0 |
| `get_auth_state` | | Answered with `auth_state`. The only command that needs no login | measured, 2.0 |
| `add_to_queue` | `uri` | Track URIs only. The entry goes first in `upcoming`, with `source: "queue"` and a `uid` starting with `q`. Refused in a single-track run | measured, 2.0 |
| `set_shuffle` | `enabled` boolean | Connect mode: `options_changed`, then a reordered `queue_changed`. Single-track: `command_result` and nothing else | measured, 2.0 |
| `set_repeat_track`, `set_repeat_context` | `enabled` boolean | Two switches, not one mode. For `off` clear both; for `context` clear track then set context; for `track` clear context then set track. A switch set to the value it already has gets `command_result` without `options_changed` | measured, 2.0 |

`play` accepts track, album, playlist and episode URIs (documented), and on 2.0 also an artist
URI, which plays the artist's popular tracks from a context
`spotify:list:popular-release-segments-main-roles:artist_<id>` named `<artist> Popular`. A track
URI in Connect mode becomes its own context, with empty decorations, and everything upcoming is
`autoplay`. `queue_changed` broadcasts are capped at ten entries; `get_queue` without `limit`, or
with `limit: 0`, returns everything: 9 entries for an album, 49 for a playlist, 50 autoplay
entries after a single track (measured, 2.0). A queue entry's
`source` is `context`, `queue` or `autoplay`. The frames above were also captured from Soloist's
own `ctl` talking to a stand-in server on 2.0.0.5, and match the reference.

A frame is checked in this order (measured, 2.0): it must be JSON with `type` and `command`, or
the answer is `invalid JSON or missing required fields`; then the daemon must be logged in, or
the answer is `command requires authentication`. Arguments and command names are only looked at
after that, so an unknown command sent before login is reported as unauthenticated. In a
single-track run the single-track check comes before the URI is validated: `play` with `uri:
"foo"` is answered `play is unavailable in single-track mode`.

### Events

Every frame has a `type`. Fields this server reads:

| Type | Fields | Meaning | Source |
| --- | --- | --- | --- |
| `auth_state` | `logged_in`, `is_active`, `device_name` | Sent as the first frame on every new socket, with `logged_in: false` when there is no session yet, and again when that changes. Commands before `logged_in: true` are refused | measured, 2.0 |
| `device_changed` | `is_active`, `device_name` | Whether Spotify is playing on this device. The only thing that tells a sounding room from one mirroring the account. A single-track run can report true, false, true within its first second | measured, 2.0 |
| `track_changed` | `item` | New current track. On 2.0 it carries no `status`; that comes in the `playback_changed` right after it | measured, 2.0 |
| `position_sync` | `position` | Position report, sent whenever the anchor moves: start, seek, pause, resume. Not a periodic tick | measured, 2.0 |
| `volume_changed` | `volume` | Level set from the Spotify app or by `set_volume` | measured, 2.0 |
| `queue_changed` | `previous[]`, `upcoming[]` | Queue either side of the current track, which is in neither list. Entries carry `uid`, `source`, `item`. A context change sends a short one (3 entries) first and the full one, at most ten, about 200 ms later | measured, 2.0 |
| `error` | `message` | A refused command, only to the client that sent it; the socket stays open. Never re-emit under the name `error` | measured, 2.0 |
| `playback_state` | `status`, `item`, `context`, `position`, `volume`, `is_active`, `options`, `available_actions` | Full snapshot: on connect when logged in (with `status: "idle"` and empty `item` and `context` when nothing plays), in answer to `get_state`, and after every status change, seek and skip | measured, 2.0 |
| `playback_changed` | `status` | Status alone changed | measured, 2.0 |
| `context_changed` | `context` | The album, playlist or show being played from, as an entity. A single-track run plays from `spotify:list:soloist-single-track:<id>`, `entity_type: "unknown"`, named `Soloist single-track` | measured, 2.0 |
| `options_changed` | `options` | `shuffle` (boolean), `repeat` (`off`, `context`, `track`), `playback_speed`, `modes` | measured, 2.0 |
| `command_result` | `command` | A control command was accepted and dispatched. Not proof that playback changed: a single-track run accepts `set_shuffle` and changes nothing. Query commands get their own event instead | measured, 2.0 |
| `alias_changed` | unknown | Present in the build. Never seen on the socket in any of the 2.0 runs | name only |

Fields that can ride on any event:

- `status`: `playing`, `paused`, `buffering`, `idle` (documented). `SoloistStatus` also lists
  `stopped`, which the reference does not. `buffering` precedes every start, seek and skip, and
  `idle` follows the last track of a single-track run.
- `position`: `position_ms`, `timestamp_ms` (Unix epoch ms on the daemon's clock) and `speed`
  (`0` while buffering or paused, `1` while playing). The reference's estimator is
  `position_ms + (now - timestamp_ms) * speed`.
- `available_actions`: an object keyed by action name, listing what Spotify accepts right now:
  `pause`, `play`, `seek`, `seek_forward`, `seek_backward`, `skip_next`, `skip_prev`,
  `add_to_queue`, `shuffle`, `set_repeat`. Action names, not always command names: `shuffle`
  stands for `set_shuffle`. Values are `{}`, except `seek_forward` and `seek_backward`, which
  carry `step_ms: 15000`. `skip_prev` appears only once there is a previous track. A single-track
  run offers only `pause` or `play`, the seeks and `skip_next` (measured, 2.0).
- `options.modes`: `{}` while idle, `{ "context_enhancement": "NONE" }` once something plays; the
  reference also names `RECOMMENDATION`.
- `item`: `uri`, `entity_type` (`track`, `episode`, `artist`, `album`, `playlist`, `show`, `ad`,
  `unknown`) plus `decorations` with `playback.content_ratings[]` (for example `explicit`) and `identity.name`, `creators[].entity…identity.name`,
  `parent.entity…identity.name` (album), `playback.duration_ms` and `visual_identity.cover[]`
  (`url`, `size` of `small`, `default`, `large` or `xlarge`). See `readTrack`.
- **The name can change under a track.** `track_changed` and the first `playback_state` carry the
  name the context lists ("Never Gonna Give You Up"); the `playback_state` once it plays carries
  the track's own, version suffix included ("Never Gonna Give You Up - 2022 Remaster"). Measured,
  2.0.

### Error messages

All measured on 2.0 except where noted; the full list the dispatcher can send is in section 9.

| `message` | Cause |
| --- | --- |
| `command requires authentication` | Sent before `auth_state` reported `logged_in: true` |
| `unknown command: <x>` | For example `resume` |
| `seek_to_restricted` | Seek before the track allows it. Measured on 1.3.8.12; not seen on 2.0 |
| `invalid JSON or missing required fields` | Not JSON, no `type` or `command`, or an argument of the wrong type (`enabled: "yes"`) |
| `<command> is unavailable in single-track mode` | `play` with a URI and `add_to_queue` in a single-track run |

### `soloist ctl`

A client for the same socket, built into the binary. It finds the daemon through `ws.addr` and
`ws.port` in `-D <data-dir>`, or takes `-w <addr>:<port>` directly. `status` needs no login and
prints `soloist: running (pid <n>)`, `ws: listening on <addr>:<port>`, `logged in: yes|no` and,
once logged in, `active device: yes|no`. Control commands print nothing when accepted and the
`error` message with exit 3 when refused (measured, 2.0).

| Command | Does |
| --- | --- |
| `status` | Login, active device and `ws:` address |
| `now [--json]` | Current playback: `<title> - <artist>`, `playing \| 0:05 / 3:33 \| vol 100%`, `from: <context>`. `--json` prints the raw `playback_state` |
| `queue [n] [--json]` | Upcoming tracks, 10 by default. `n` must be positive. `--json` prints the raw `queue_changed` |
| `play [uri]`, `pause`, `next`, `prev` | Transport |
| `seek <ms>`, `volume <0-100>` | Position and level |
| `shuffle <on\|off>`, `repeat <off\|context\|track>` | Modes. `shuffle` also takes `true`, `false`, `1`, `0` |
| `add-to-queue <uri>` | Queue a track |
| `activate`, `deactivate` | Take or release the account's playback |
| `trace` | Stream every WebSocket event to stdout as `<epoch ms> <json>`; `connected to ws://…` goes to stderr. Starts with the `auth_state` and `playback_state` every new socket gets |

`ctl trace` is the quickest way to turn a "name only" event into a measured one: run it against a
room's daemon and use the Spotify app.

## 7. What changed from 1.3.10 to 2.0

From the changelog in the archive and a comparison of the two builds' help text.

| Since | Change | What it means here |
| --- | --- | --- |
| 1.4 | `soloist setup-api-key` saves a key per data directory; `-k` becomes an override | The key could leave the argument list, which ends the process-table exposure noted in `soloistProcess.ts`. Every store would need the key set up, and `promotePairedStore` swaps the whole data directory, so the staged store needs it too |
| 1.4 | `--audio-device` replaces `--pipewire-device` | Nothing; neither is passed |
| 2.0 | Port 0 publishes `ws.port` | The workaround in `startPersistent` is no longer needed, and costs nothing to keep |
| 2.0 | Single-track mode requires Premium | The API key can only be created by a Premium account, so the key's owner is never affected. What it hits is any other account paired on the same server: one key serves every account store, and a Free account among them can no longer play this server's queue. The refusal has its own line, which `runTracked` reports as `premium_required` |
| 2.0 | `deactivate` ends a single-track run | Any `deactivate` sent to a track run is now a stop. `soloistTrackRun.ts` sends none today |
| 2.0 | Single-track rejects commands that enqueue or start other playback | `soloistTrackRun.ts` sends only `play` without a URI to resume, and 2.0.0.5 accepts it: a run paused at 0:14 for 8 s carried on from 0:14 in the same process, with no `error` frame (measured) |

The WebSocket command and event names are the same in both builds. New names in 2.0, shape
unknown: `play_request_rejected`, `activation_rejected`. Neither reached the socket in any 2.0
run.

## 8. Where the adapter stands against the reference

What the documented interface offers and `src/adapters/inputs/spotify/soloist` does not use, and
why. Most useful first.

| Offered | Today | Worth doing |
| --- | --- | --- |
| `queue_changed` entry `source: "autoplay"` | `source` is carried but not acted on | Tell recommendations from the listener's own queue; `player.autoplay` is not honoured, so this is the only signal. Needs a place in the queue item to show it first; there is none today |
| `context_changed` | Not read | The name of the album or playlist a taken-over room plays from. Needs a field for a name; `station` in the metadata holds a URI |
| `CHANGELOG.md` in the archive | Discarded by `extractSoloistFromArchive` | Keep it and show what changed when a build is installed |
| `setup-api-key` (1.4) | `-k` on every command line | Would take the key out of the process table, but measured on 2.0 it is stored as a 64-byte blob with mode 664, readable by the same local users, and cannot be compared with the configured key, so every store would need it set again on every change. Not worth it while the server runs in its own container |
| `playback_state` on connect and `get_state` | The state is built up from granular events | Ask once after a takeover instead of waiting for the listener to change something |
| `get_auth_state` | Not sent | Ask rather than rely on having seen the frame sent at connect |
| `position.timestamp_ms` and `speed` | Only `position_ms` is read | Little to gain: `position_sync` only comes on a jump (start, seek, pause, resume), and the zone keeps its own clock between them |

In use since 2.0 was measured: `options_changed`, `set_shuffle` and the repeat switches for a room
the Spotify app drives; `entity_type: "ad"`, shown as an advertisement; `command_result` and
`error`, matched to the command that caused them so a refusal is logged with its name;
`pause` and `play` for a room the app drives, sent when the room itself is paused or resumed; and
`login failed` and the Premium refusal as faults of their own (section 4).

Things this server relies on that the reference does not promise:

- **The `prefs` files.** The reference says Soloist "does not currently read a configuration
  file" and documents no setting for quality, normalisation, crossfade or autoplay. Section 3
  works because the engine underneath still reads the desktop client's stores. Any build can end
  that silently, which is what `scripts/soloist-quality-probe.ts` is for.
- **`-i 100` as a label.** The reference only says that without `-i` the system volume is used.
- **Fetching the archive from the CDN.** The reference asks integrators not to redistribute
  builds and to link users to its downloads page. `soloistUpdater.ts` downloads on the user's own
  machine from the URLs that page lists, and ships nothing.

One point for the maintainers rather than the code: Spotify's Developer Policy, as summarised
from <https://developer.spotify.com/policy>, has rules against mixing or overlapping Spotify
content with other audio and against combining it with other services' content. This server's
own crossfade and its mixed queues touch both. Read the policy text itself before relying on this
summary.

## 9. What the code accepts beyond the reference

A static pass over 2.0.0.5, looking for controls the reference does not mention. Scope: the
option parser, the control-channel dispatcher and the preference keys. Nothing about how Soloist
signs in, talks to Spotify or handles audio data was looked at.

**There are no hidden options and no hidden commands.**

- The option parser registers exactly these: `help`, `device-name`, `data-dir`, `cache-dir`,
  `cache-size`, `audio-device`, `pipewire-device`, `initial-volume`, `verbose`, `version`, `ws`,
  `api-key`, `single-track`, `pair`. Measured on 2.0, only an unknown short option is answered
  with `Error: Unknown option: <x>`; unknown long options and stray arguments are ignored (section
  2). `setup-api-key` takes only `--data-dir` and `--help`, and answers anything else with
  `Error: unrecognised option '<x>'`.
- The dispatcher knows exactly the documented commands: `get_auth_state`, `get_state`,
  `get_queue`, `play`, `pause`, `skip_next`, `skip_prev`, `seek`, `set_volume`, `set_shuffle`,
  `set_repeat_context`, `set_repeat_track`, `add_to_queue`, `activate`, `deactivate`. Anything
  else is answered with `unknown command: <x>`.
- It emits exactly the documented events: `auth_state`, `playback_state`, `track_changed`,
  `playback_changed`, `context_changed`, `options_changed`, `queue_changed`, `position_sync`,
  `volume_changed`, `device_changed`, `command_result`, `error`. `alias_changed` belongs to the
  engine and never reaches the socket.
- No environment variable carries the API key. The ones the build reads are `STATE_DIRECTORY`,
  `XDG_DATA_HOME`, `CACHE_DIRECTORY`, `XDG_CACHE_HOME`, `PIPEWIRE_CONFIG_DIR`, the proxy
  variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`) and the certificate paths
  (`SSL_CERT_FILE`, `SSL_CERT_DIR`, `SPOTIFY_SSL_CERT_FILE`, `SPOTIFY_SSL_CERT_DIR`).

**Error messages the dispatcher can send**, which the reference does not list. Every one was
also measured on 2.0:

| `message` | When |
| --- | --- |
| `invalid JSON or missing required fields` | Not JSON, or no `type` and `command` |
| `unknown message type: <x>` | `type` is not `command` |
| `command requires authentication` | Not logged in, for everything but `get_auth_state` |
| `unknown command: <x>` | Not one of the fifteen |
| `play requires a valid playable Spotify URI` | `play` with a `uri` it cannot use |
| `seek requires an explicit non-negative position_ms` | Missing or negative |
| `set_volume requires an explicit volume in the 0-100 range` | Missing or out of range |
| `<command> requires an explicit enabled value` | `set_shuffle`, `set_repeat_context`, `set_repeat_track` without `enabled`. With an `enabled` that is not a boolean the answer is `invalid JSON or missing required fields` |
| `add_to_queue requires a valid Spotify track URI` | Not a track URI |
| `get_queue limit must be non-negative` | Negative `limit` |
| `<command> is unavailable in single-track mode` | Since 2.0. The check sits on `add_to_queue` and `play`, before the URI is validated. `play` without a URI is not caught: it resumes |

`available_actions` has two keys with no command behind them, `seek_forward` and `seek_backward`,
which carry `step_ms: 15000`.

**The only undocumented controls are the engine's preference keys** (section 3). They can be
derived from the code: every key is registered with a type and a default through one of two
routines, and read back through a typed getter. The table lists what 2.0.0.5 registers for audio
and storage. Type and default are read from the code; the meaning is the name's, and nothing here
has been measured except where section 3 says so.

| Key | Type | Default | Written by this server |
| --- | --- | --- | --- |
| `audio.play_bitrate_enumeration` | int | 0 | yes |
| `audio.play_bitrate_non_metered_enumeration` | int | 0 | yes |
| `audio.play_bitrate_non_metered_migrated` | bool | false | yes, `true` |
| `audio.sync_bitrate_enumeration` | int | 3 (160 kbps) | no |
| `audio.allow_downgrade` | bool | **true** | no |
| `audio.resync_bitrate_v2` | bool | false | no |
| `audio.hifi_upgraded` | bool | false | no |
| `audio.normalize_v2` | bool | **true** | yes |
| `audio.loudness.environment` | int | 1 | no |
| `audio.gapless_v2` | bool | true | no |
| `audio.crossfade_v2` | bool | false | yes, `false` |
| `audio.crossfade.time_v2` | int, ms | 5000 | no |
| `audio.automix` | bool | true | no |
| `audio.downmixer_v2` | bool | false | no |
| `audio.crossfeed_v2`, `audio.crossfeed.intensity_v2` | bool, int | false, 50 | no |
| `audio.equalizer_v2` and six `audio.equalizer.*_gain_v2` | bool, int | false, 0 | no |
| `audio.playback_speed_v2`, `audio.episode.speed` | int, percent | 100 | no |
| `audio.exclusive_mode`, `audio.device_selected` | bool, string | not read | no |
| `storage.size` | int, MB | 0 | by Soloist, from `-z` |
| `storage.location` | string | none | no |

The quality enumeration is a table of seven steps, the same in 1.3.10.51 and 2.0.0.5. The last
column is what 2.0.0.5 delivered for each value, read from `-v` (section 2), with both
`play_bitrate` keys set to the value, on a fast connection and a 16-bit track:

| Value | Bitrate in the table | Reads as | Delivered |
| --- | --- | --- | --- |
| 0 | 0 | No fixed bitrate: the registered default | Vorbis, 160 kbps |
| 1 | 24 000 | Low | Vorbis, 160 kbps |
| 2 | 96 000 | Normal | Vorbis, 160 kbps |
| 3 | 160 000 | High | Vorbis, 160 kbps |
| 4 | 320 000 | Very high | Vorbis, 320 kbps |
| 5 | 700 000 | Lossless | FLAC, step 700 kbps, file 1 012 kbps |
| 6 | 3 200 000 | A second lossless step; the build also names a 24-bit FLAC format | The same as 5 |
| above 6 | 160 000 | Fallback | Vorbis, 160 kbps (7 tried) |

What follows for this server:

- **4 is "Very high", not Automatic.** It delivers a fixed 320 kbps Vorbis stream, the best there
  is short of lossless, so it stays what a room plays with lossless off; the constant is now
  `QUALITY_VERY_HIGH`.
- **There is no lower tier and no adaptive one.** 0 to 3 all gave 160 kbps. Whether 0 adapts on
  a slow connection was not measured.
- **6 is accepted** and on a 16-bit track gives the same as 5. Whether it selects 24-bit FLAC on a
  hi-res track was not measured.
- **`audio.allow_downgrade`** made no difference on a fast connection, set either way. What it does
  on a slow one was not measured.

Two cautions:

- **`player.autoplay` is not among the registered keys.** No `player.*` key is registered this
  way at all, which fits section 3: written, not honoured. Autoplay is not a preference here.
- **The `*_migrated_to_ps` flags** (`audio.normalization_migrated_to_ps`,
  `audio.gapless_migrated_to_ps`, `audio.crossfade_migrated_to_ps`,
  `audio.non_metered_quality_migrated_to_playback_settings`) default to false and mark a setting
  as moved to another store. 2.0 sets two of them at sign-in: `audio.gapless_migrated_to_ps=true`
  and `audio.crossfade_migrated_to_ps=true` appear in the account's `prefs` straight after
  pairing (measured). The quality keys still count (the table above). Whether the
  `audio.crossfade_v2` this server writes still counts was not measured; a single-track run never
  crossfades, so it only matters for a room's Connect daemon.

## 10. Open leads

These need either a Free account or conditions not set up yet.

- The exit code that follows `Single-track mode requires Spotify Premium.` Needs a Free account.
- The numbers in `single-track: player error (<n>)` beyond 22 and 24. A track id that does not
  exist does not produce one: the run hits the 60-second start timeout instead.
- Whether 6 selects 24-bit FLAC on a hi-res track, and what 0 and `audio.allow_downgrade` do on a
  slow connection.
- Whether `audio.crossfade_v2` still counts now that 2.0 marks crossfade as migrated.
- A single-track run of an episode. The one tried (`spotify:episode:512ojhOuo1ktJprKbVcKyQ`) hit
  the start timeout; whether that id is playable was not checked.
