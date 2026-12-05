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
  this server's log. Events and the answers to commands are still unmeasured on 2.0.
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
  `-i 100` only sets what the Spotify app shows.
- **Output goes to PulseAudio or PipeWire**, both loaded at run time (`libpulse.so.0`,
  `libpipewire-0.3.so.0`). This server points it at its own socket with `PULSE_SERVER`,
  `PULSE_CLIENTCONFIG` and `PIPEWIRE_RUNTIME_DIR`; see `pulseSoundCard.ts`.

Validation messages (help text): `--api-key requires a nonempty key`, `--device-name is required`,
`--initial-volume must be 0-100`, `--cache-size must be 0 (no limit) or >= 100`,
`--ws requires <addr>:<port> (e.g. 127.0.0.1:9090)`,
`--single-track requires a valid playable Spotify URI`,
`--single-track requires a valid single playable Spotify URI`.

## 3. Files in the data directory

| Path | What it is | Source |
| --- | --- | --- |
| `.lock`, `soloist.pid` | One process per directory; a second refuses to start. A process ended with SIGKILL leaves no stale lock: the next start succeeds | measured, 2.0 |
| `.device_id` | The device id reported on the `ready` line | measured, 2.0 |
| `credentials/api_key` | The key saved by `setup-api-key`. Since 1.4 | measured, 2.0 |
| `cache/` | Engine state that stays under the data directory whatever `-C` says | measured, 2.0 |
| `ws.addr`, `ws.port` | Where the WebSocket API listens. `ws.port` is missing when port 0 was asked for | measured |
| `settings/prefs` | Global `key=value` preferences, read at startup only | measured |
| `settings/Users/<account>/prefs` | Per-account preferences. Override the global file key by key; exist only after a sign-in | measured |
| `crashpad/` | Crash report database of the bundled crash handler | help text |

Preferences this server writes before every start (`applyPreferences`), because no flag or
command sets them:

| Key | Value | Effect |
| --- | --- | --- |
| `audio.play_bitrate_enumeration` | 1–5 | Quality on metered connections. 5 is lossless, 4 is Automatic; out of range falls back to about 160 kbps |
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
| `playing <uri> "<title>" by "<artist>" [m:ss / m:ss]` | Position and duration. Logged when playback starts or resumes, and every 10 s while it plays | measured, 2.0 |
| `paused <uri> "<title>" by "<artist>" [m:ss / m:ss]` | Playback paused at that position | measured, 2.0 |
| `stopped` | A single-track run reached the end of its track. Followed by `shutting down` and exit 0 | measured, 2.0 |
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
| `single-track: requested item did not start within 60 seconds` | Start timeout | help text |
| `single-track: playback made no progress for 60 seconds` | Stall timeout; exits 1 | measured |
| `single-track: playback did not finish within expected duration plus 60 seconds` | Overrun timeout | help text |

### Startup failures

| Line | Meaning | Source |
| --- | --- | --- |
| `Error: another session is running for data directory "<path>".` then `Stop the running session before starting soloist again.` | Lock is held; exits 1 | measured |
| `Error: cannot lock data directory "<path>"` | Same outcome | measured |
| `Error: cannot create data directory "<path>"` / `cache directory` | Path not writable | help text |
| `Error: --data-dir is required (no platform default available)` / `--cache-dir` | Flag missing | help text |
| `client expired, please update to a newer version. Exiting with exit code <n>` | Build is past 90 days | help text |
| `Error: API key setup is incomplete. Run soloist setup-api-key with the same --data-dir, or supply --api-key.` | No `-k` and no saved key in this data directory; exits 1. Since 1.4 | measured, 2.0 |
| `Error: cannot read API key. Supply one nonempty line without spaces (at most 4096 characters).` | `setup-api-key` got an empty line; exits 1 | measured, 2.0 |
| `login failed: make sure the API key is valid` | Key refused. Since 1.4 | help text |
| `waiting for network` | No connectivity at start. Since 1.4 | help text |

`soloistProcess.ts` turns three of these into a `SoloistRunFault`: `store_busy` (the lock lines),
`unpaired` (`waiting for login`, `requires stored credentials`) and `expired` (exit code 10).

## 5. Exit codes

| Code | When | Source |
| --- | --- | --- |
| 0 | Single track played to its end; pairing completed; `setup-api-key` saved a key | measured, also on 2.0 for the first two |
| 0 | Stopped by SIGTERM or SIGINT, in any mode, after a clean `shutting down`. A pairing nobody completed exits 0 this way too | measured, 2.0 |
| 1 | Every startup failure: missing or invalid flag, missing key, lock held, unpaired single-track store, unusable URI. Also the single-track stall timeout. The log line is the report | measured, 2.0 |
| 10 | Build expired | measured |
| 137 | SIGKILL, as the shell reports it; Node reports `code === null` with a signal | measured, 2.0 |

`soloist ctl` has its own codes (measured, 2.0):

| Code | When |
| --- | --- |
| 0 | `status` against a running daemon |
| 1 | Unknown command or bad arguments |
| 2 | No daemon for this data directory: `soloist: not running (no pid file at <path>)`, or `error: cannot determine websocket port` |
| 3 | The command was sent and refused or unanswered, for example `error: not logged in` |

The exit code alone never identifies a pairing result: a pairing told to stop exits the same way
as one that completed, so `soloistPairing.ts` checks the store.

## 6. WebSocket control channel

Plain WebSocket on the address given to `-w`, JSON text frames, no authentication of its own.
This server binds it to `127.0.0.1`.

### Commands

Frame: `{ "type": "command", "command": "<name>", ...arguments }`.

| Command | Arguments | Notes | Source |
| --- | --- | --- | --- |
| `play` | `uri` optional | With a URI plays it; without resumes. There is no `resume` | measured |
| `pause` | | | measured |
| `skip_next`, `skip_prev` | | Only meaningful while Soloist holds the queue | measured |
| `seek` | `position_ms` | Refused with `seek_to_restricted` in the first ~300 ms of a track; wait for `seek` in `available_actions` | measured, 1.3.8.12 |
| `set_volume` | `volume` 0–100 | A label only, see section 2 | measured |
| `activate` | | Become the device the account plays on. Without it `play` goes to whichever device holds the session | measured |
| `deactivate` | | Give the account back. Since 2.0 it also ends a single-track run (changelog) | measured |
| `get_queue` | `limit` optional | Answered with a `queue_changed`. `ctl queue` sends `limit: 10` | measured |
| `get_state` | | Answered with `playback_state` | documented |
| `get_auth_state` | | Answered with `auth_state`. The only command that needs no login | documented |
| `add_to_queue` | `uri` | Track URIs only | documented |
| `set_shuffle` | `enabled` boolean | | documented |
| `set_repeat_track`, `set_repeat_context` | `enabled` boolean | Two switches, not one mode. For `off` clear both; for `context` clear track then set context; for `track` clear context then set track | documented |

`play` accepts track, album, playlist and episode URIs. `queue_changed` broadcasts are capped at
ten entries; `get_queue` without `limit`, or with `limit: 0`, returns everything. A queue entry's
`source` is `context`, `queue` or `autoplay`. The frames above were also captured from Soloist's
own `ctl` talking to a stand-in server on 2.0.0.5, and match the reference.

A frame is checked in this order (measured, 2.0): it must be JSON with `type` and `command`, or
the answer is `invalid JSON or missing required fields`; then the daemon must be logged in, or
the answer is `command requires authentication`. Arguments and command names are only looked at
after that, so an unknown command sent before login is reported as unauthenticated.

### Events

Every frame has a `type`. Fields this server reads:

| Type | Fields | Meaning | Source |
| --- | --- | --- | --- |
| `auth_state` | `logged_in`, `is_active`, `device_name` | Sent as the first frame on every new socket, with `logged_in: false` when there is no session yet, and again when that changes. Commands before `logged_in: true` are refused | measured, 2.0 |
| `device_changed` | `is_active` | Whether Spotify is playing on this device. The only thing that tells a sounding room from one mirroring the account | measured |
| `track_changed` | `item`, `status` | New current track | measured |
| `position_sync` | `position.position_ms` | Position report | measured |
| `volume_changed` | `volume` | Level set from the Spotify app | measured |
| `queue_changed` | `previous[]`, `upcoming[]` | Queue either side of the current track, which is in neither list. Entries carry `uid`, `source`, `item` | measured |
| `error` | `message` | A refused command. Never re-emit under the name `error` | measured |
| `playback_state` | `status`, `item`, `context`, `position`, `volume`, `is_active`, `options`, `available_actions` | Full snapshot: on connect when logged in, in answer to `get_state`, and after broad changes | documented |
| `playback_changed` | `status` | Status alone changed | documented |
| `context_changed` | `context` | The album, playlist or show being played from, as an entity | documented |
| `options_changed` | `options` | `shuffle` (boolean), `repeat` (`off`, `context`, `track`), `playback_speed`, `modes` | documented |
| `command_result` | `command` | A control command was accepted and dispatched. Not proof that playback changed. Query commands get their own event instead | documented |
| `alias_changed` | unknown | Present in the build | name only |

Fields that can ride on any event:

- `status`: `playing`, `paused`, `buffering`, `idle` (documented). `SoloistStatus` also lists
  `stopped`, which the reference does not. `buffering` also precedes the move to the next track.
- `position`: `position_ms`, `timestamp_ms` (Unix epoch ms on the daemon's clock) and `speed`
  (`0.0` when not advancing). The reference's estimator is
  `position_ms + (now - timestamp_ms) * speed`.
- `available_actions`: an object keyed by action name, listing what Spotify accepts right now:
  `pause`, `play`, `seek`, `seek_forward`, `seek_backward`, `skip_next`, `skip_prev`,
  `add_to_queue`, `shuffle`, `set_repeat`. Action names, not always command names: `shuffle`
  stands for `set_shuffle`.
- `item`: `uri`, `entity_type` (`track`, `episode`, `artist`, `album`, `playlist`, `show`, `ad`,
  `unknown`) plus `decorations` with `playback.content_ratings[]` (for example `explicit`) and `identity.name`, `creators[].entity…identity.name`,
  `parent.entity…identity.name` (album), `playback.duration_ms` and `visual_identity.cover[]`
  (`url`, `size` of `default`, `large` or `xlarge`). See `readTrack`.

### Error messages

| `message` | Cause | Source |
| --- | --- | --- |
| `command requires authentication` | Sent before `auth_state` reported `logged_in: true` | measured |
| `unknown command` | For example `resume` | measured |
| `seek_to_restricted` | Seek before the track allows it | measured |
| `invalid JSON or missing required fields` | Malformed frame | help text |
| `<command> is unavailable in single-track mode` | Since 2.0 a single-track run refuses commands that enqueue or start other playback | help text |

### `soloist ctl`

A client for the same socket, built into the binary. It finds the daemon through `ws.addr` and
`ws.port` in `-D <data-dir>`, or takes `-w <addr>:<port>` directly. `status` needs no login and
prints `soloist: running (pid <n>)`, `ws: listening on <addr>:<port>` and `logged in: yes|no`.

| Command | Does |
| --- | --- |
| `status` | Login, active device and `ws:` address |
| `now [--json]` | Current playback |
| `queue [n]` | Upcoming tracks, 10 by default |
| `play [uri]`, `pause`, `next`, `prev` | Transport |
| `seek <ms>`, `volume <0-100>` | Position and level |
| `shuffle <on\|off>`, `repeat <off\|context\|track>` | Modes |
| `add-to-queue <uri>` | Queue a track |
| `activate`, `deactivate` | Take or release the account's playback |
| `trace` | Stream every WebSocket event to stdout |

`ctl trace` is the quickest way to turn a "name only" event into a measured one: run it against a
room's daemon and use the Spotify app.

## 7. What changed from 1.3.10 to 2.0

From the changelog in the archive and a comparison of the two builds' help text.

| Since | Change | What it means here |
| --- | --- | --- |
| 1.4 | `soloist setup-api-key` saves a key per data directory; `-k` becomes an override | The key could leave the argument list, which ends the process-table exposure noted in `soloistProcess.ts`. Every store would need the key set up, and `promotePairedStore` swaps the whole data directory, so the staged store needs it too |
| 1.4 | `--audio-device` replaces `--pipewire-device` | Nothing; neither is passed |
| 2.0 | Port 0 publishes `ws.port` | The workaround in `startPersistent` is no longer needed, and costs nothing to keep |
| 2.0 | Single-track mode requires Premium | The API key can only be created by a Premium account, so the key's owner is never affected. What it hits is any other account paired on the same server: one key serves every account store, and a Free account among them can no longer play this server's queue. The refusal has its own line, which `runTracked` does not recognise yet, so it surfaces as a plain failed run |
| 2.0 | `deactivate` ends a single-track run | Any `deactivate` sent to a track run is now a stop. `soloistTrackRun.ts` sends none today |
| 2.0 | Single-track rejects commands that enqueue or start other playback | `soloistTrackRun.ts` sends only `play` without a URI to resume, and 2.0.0.5 accepts it: a run paused at 0:14 for 8 s carried on from 0:14 in the same process, with no `error` frame (measured) |

The WebSocket command and event names are the same in both builds. New names in 2.0, shape
unknown: `play_request_rejected`, `activation_rejected`.

## 8. Where the adapter stands against the reference

What the documented interface offers and `src/adapters/inputs/spotify/soloist` does not use yet,
most useful first.

| Offered | Today | Worth doing |
| --- | --- | --- |
| `position.timestamp_ms` and `speed` on `position_sync` | Only `position_ms` is read, so a report is taken as "now" whenever it arrives | Anchor the position on the daemon's timestamp. Both run on one machine, so the clocks agree |
| `options_changed`, `set_shuffle`, `set_repeat_*` | Not read, not sent | A room taken over from the Spotify app can show and change shuffle and repeat like any other source |
| `entity_type: "ad"` | Not read | A room's daemon signed in by a Free account plays ads. Recognise them instead of presenting them as a track |
| `queue_changed` entry `source: "autoplay"` | `source` is carried but not acted on | Tell recommendations from the listener's own queue; `player.autoplay` is not honoured, so this is the only signal |
| `command_result` and `error` per command | Commands are fire-and-forget; `waitUntilActive` infers success from later events | Resolve a command on its `command_result` or `error`, so a refusal is known at once instead of by timeout |
| `playback_state` on connect and `get_state` | The state is built up from granular events | Ask once after a takeover instead of waiting for the listener to change something |
| `context_changed` | Not read | The name of the album or playlist a taken-over room plays from |
| `get_auth_state` | Not sent | Ask rather than rely on having seen the frame sent at connect |
| `setup-api-key` (1.4) | `-k` on every command line | Save the key per store and drop it from the process table |
| `Single-track mode requires Spotify Premium.` (2.0) | Surfaces as a failed run | A fourth `SoloistRunFault`, so the screen can say why |
| `CHANGELOG.md` in the archive | Discarded by `extractSoloistFromArchive` | Keep it and show what changed when a build is installed |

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
  `api-key`, `single-track`, `pair`. Anything else is answered with `Unknown option: <x>`.
  `setup-api-key` takes only `--data-dir` and `--help`.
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

**Error messages the dispatcher can send**, which the reference does not list:

| `message` | When |
| --- | --- |
| `invalid JSON or missing required fields` | Not JSON, or no `type` and `command` |
| `unknown message type: <x>` | `type` is not `command` |
| `command requires authentication` | Not logged in, for everything but `get_auth_state` |
| `unknown command: <x>` | Not one of the fifteen |
| `play requires a valid playable Spotify URI` | `play` with a `uri` it cannot use |
| `seek requires an explicit non-negative position_ms` | Missing or negative |
| `set_volume requires an explicit volume in the 0-100 range` | Missing or out of range |
| `<command> requires an explicit enabled value` | `set_shuffle`, `set_repeat_context`, `set_repeat_track` without a boolean |
| `add_to_queue requires a valid Spotify track URI` | Not a track URI |
| `get_queue limit must be non-negative` | Negative `limit` |
| `<command> is unavailable in single-track mode` | Since 2.0. The check sits on `add_to_queue` and `play`. `play` without a URI is not caught: it resumes (measured) |

`available_actions` has two keys with no command behind them, `seek_forward` and `seek_backward`.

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

The quality enumeration is a table of seven steps, the same in 1.3.10.51 and 2.0.0.5:

| Value | Bitrate in the table | Reads as |
| --- | --- | --- |
| 0 | 0 | No fixed bitrate: the registered default, so presumably Spotify's Automatic |
| 1 | 24 000 | Low |
| 2 | 96 000 | Normal |
| 3 | 160 000 | High |
| 4 | 320 000 | Very high |
| 5 | 700 000 | Lossless |
| 6 | 3 200 000 | A second lossless step; the build also names a 24-bit FLAC format |
| above 6 | 160 000 | Fallback |

Three things follow for this server, each to be confirmed with
`scripts/soloist-quality-probe.ts` before anything is changed:

- **`QUALITY_AUTOMATIC = '4'` is probably "Very high", not Automatic.** The table gives 4 a fixed
  320 kbps and makes 0 the value without a bitrate. `soloistProcess.ts` says 4 is Automatic.
- **6 is a step the table accepts.** `soloistProcess.ts` records that anything outside 1–5 falls
  back to about 160 kbps, which this table contradicts for 6. Either a second check elsewhere
  rejects it, or that measurement predates the step.
- **`audio.allow_downgrade` defaults to true** and is not written. If it does what its name says,
  a room set to lossless may still be handed a lower tier on a slow connection, silently.

Two cautions:

- **`player.autoplay` is not among the registered keys.** No `player.*` key is registered this
  way at all, which fits section 3: written, not honoured. Autoplay is not a preference here.
- **The `*_migrated_to_ps` flags** (`audio.normalization_migrated_to_ps`,
  `audio.gapless_migrated_to_ps`, `audio.crossfade_migrated_to_ps`,
  `audio.non_metered_quality_migrated_to_playback_settings`) default to false and mark a setting
  as moved to another store. No local `prefs` file carries one today. If a future build sets
  them, the values this server writes may stop counting.

## 10. Open leads

All of these need a signed-in session on 2.0.

- The exit code that follows `Single-track mode requires Spotify Premium.`
- What quality values 0, 4 and 6 deliver, and whether `audio.allow_downgrade=false` keeps a
  lossless stream lossless. `scripts/soloist-quality-probe.ts tier` measures each.
- The numbers in `single-track: player error (<n>)` beyond 22 and 24. The reference documents one
  exit code, 1, for every single-track playback failure.
- Whether `-v` reports the quality tier a track was played at; nothing reports it today.
