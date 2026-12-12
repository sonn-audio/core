# Running sonn core under another program

For a program that installs sonn core and runs it as a process of its own: a plugin for a home
automation box, a container that hosts several services, a systemd unit. It says what such a host
sets, what it can rely on, and what it has to take as it is.

The standalone image is one such host. Nothing here is a separate mode: these are the same
settings the image uses, and a server started without any of them behaves as it always did.

## Install and start

```sh
npm install @sonn-audio/core
SONN_DATA_DIR=/var/lib/sonn SONN_LOG_LEVEL=info npx sonn-core
```

Node 24 or newer. The package brings its own locked dependencies.

- **ffmpeg.** A distribution ffmpeg on `PATH` is used when it has the encoders the server needs,
  and is the better choice: the one that comes with the package is statically linked and cannot
  resolve hostnames on some systems. Install one where you can.
- **yt-dlp.** Does not come with the package. It is found on `PATH` or through `YTDLP_BIN`.

Run it as a process, not as a module: it installs its own signal handlers and ends the process
when it is told to stop.

`sonn-core` (and `npm start`) is the launcher. It runs the server as a child process and starts it
again when an update has been installed, so the host does not have to. SIGINT, SIGTERM and SIGHUP
are passed on to the server, and the launcher ends with the server's exit status, so a host sees
the same ends it would see from the server itself. Killing the launcher with SIGKILL ends the
server too.

Start the launcher, not `dist/server.js`. The launcher is what picks the version an in-app update
installed; a server started directly runs the version it belongs to, so an update stays pending
however often it is restarted. A systemd unit runs it with node itself:

```ini
ExecStart=/usr/bin/node /opt/sonn/node_modules/@sonn-audio/core/dist/launch.js
```

## The three directories

| Directory | What is in it | Where it is |
|---|---|---|
| Install | The code and the files it ships with. Never written to; may be read-only. | Where npm put the package. |
| Data | Everything the server writes: configuration, sessions, music, alert sounds, fetched web bundles. | `SONN_DATA_DIR`, or `data/` under the working directory when it is not set. |
| Host | What a deployment adds beside the code, and the versions an in-app update installs (`versions/`). | The working directory. Must be writable for in-app updates to work. |

Give each installation its own data directory and its own working directory. Moving an
installation means moving the data directory.

## Settings

| Variable | Effect |
|---|---|
| `SONN_DATA_DIR` | The data directory. |
| `SONN_LOG_LEVEL` | The least that is written to the console: `error`, `warn`, `info`, `debug` or `spam`. Without it a fresh installation writes nothing, because the level saved in the configuration starts at `none`. The level chosen in the admin screen still applies when it asks for more. |
| `SONN_LOXONE_MINISERVER` | The Miniserver this installation belongs to: `host`, `host:port` or `http(s)://host[:port]`. See "A Loxone installation from the first start". |
| `LOX_RESTART_SUPERVISED` | Only for a host that starts `dist/server.js` itself instead of `sonn-core`: `1` says the host starts the process again when it ends (exit code 0 after an add-on update). Such a host gets no in-app update of the core itself; see "Install and start". |
| `LOX_DEPLOYMENT` | `container` or `host`, when the server's own guess at whether it runs in a container is wrong. |
| `YTDLP_BIN` | Path of the yt-dlp binary. |

## A Loxone installation from the first start

A server on its own asks two things in its admin screen before anything Loxone happens: make an
admin account, then connect Loxone. A host that is set up against a Miniserver already knows the
answers, and gives them by naming that Miniserver in `SONN_LOXONE_MINISERVER`. On an
installation where nobody has chosen yet:

- Loxone is on from the first start, so the Miniserver can pair without anyone switching it on.
- There is no first-run step and no local admin account. Local accounts can be made later.
- The admin screen asks for a login from the first minute, and the Miniserver's users sign in.
  Only a user with admin rights there gets in. Until a Miniserver has paired the login is
  checked against the one the host named; after that against the paired one, also when it is
  another. That case is logged once.

No credentials are passed: the owner types the Loxone user in the server's own login.

What an owner chose wins over the variable. It fills in an installation that has no choice
saved; once Loxone is switched off in the admin screen it stays off at the next start, and a
data directory that already has accounts, a pairing or Loxone switched off is left as it is.

With the variable set and no local admin account, the named Miniserver is the only way in until
one has paired. If it cannot be reached, or the address is wrong, the login says so and nobody
gets in: correct the variable and start the server again. A value that is not an address is
ignored, with a warning in the output.

## Output

One line per event on stdout, errors on stderr:

```
[2026-12-07T09:39:34.798Z][INFO][Server] [env=development loxoneEnabled=false] bootstrapping audio server
```

That is `[time][LEVEL][scope|subscope]`, an optional `[key=value ...]` block, then the message.

A start that fails writes `sonn could not start: <reason>` to stderr whatever the log level.

## Knowing it is up

- `GET /api/v1/ready` answers `{"ready":true,"phase":"ready"}` once the server is serving. Poll
  this after a start.
- `GET /api/v1/health` reports the state of the parts of a running server.

Both are on the HTTP port, 7090.

## Stopping and restarting

| What happens | Exit code | What the host does |
|---|---|---|
| `SIGTERM` or `SIGINT` | 0, within 8 seconds | Nothing; it asked for this. |
| An in-app update was installed | 0, half a second after the request was answered | Start it again. The launcher then runs the new version. |
| The start failed | 1 | Start it again with a delay, and read stderr. |
| Stopping took longer than 8 seconds | 1 | As above. |

So a host that restarts the process whenever it ends, with a delay after a non-zero exit, needs
no other rule. The "Restart" button in the admin screen does not end the process: it reloads the
configuration in place.

## Updates

The server updates itself. An in-app update installs the chosen version from npm into
`versions/` under the working directory and leaves the installation the host made untouched. At
the next start the launcher runs the new version; if that version does not become ready in two
starts, the launcher goes back to the one the host installed.

A host that installs a newer package itself can do that at any time. The newer installation is
what runs from then on, and a version chosen on top of the old one is dropped.

## What a host has to take as it is

- **Ports.** HTTP, API and admin screen on 7090, the Loxone app on 7091, the Miniserver on 7095.
  They cannot be changed, and the playback protocols open ports of their own.
- **Network.** Discovery uses mDNS on 5353/udp and expects to be on the same network as the
  players. The image uses host networking for that reason.
- **Identity.** What a Miniserver sees as this Audioserver is chosen once, at the first start,
  from the hardware address of a network interface, and saved in the data directory. From then on
  it does not change: not with the network, not with the machine, and not when the configuration
  is cleared. So moving the data directory moves the identity, and two installations must never
  be started from copies of one data directory. It can be set in the admin screen.
