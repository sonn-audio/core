/**
 * The launcher as the server's supervisor.
 *
 * An update is installed beside the running version and only runs after a new start (see
 * `shared/coreVersions`). Something has to make that start. In a container it was the restart
 * policy, under a host such as Mimic the host; started with `npm start` there was nothing, and an
 * installed update waited until someone restarted the process by hand. So the launcher does not
 * load the server into its own process but starts it as a child, and starts it again when the
 * server asks for that by ending with `RESTART_EXIT_CODE`.
 *
 * Everything else the child's end means is passed on as the launcher's own exit, so whatever
 * supervises the launcher (a restart policy, systemd, a host) sees what it saw before.
 */
import { constants } from 'node:os';
import type { CoreSelection, readCorePointer } from '@/shared/coreVersions';

/** What a server ends with to be started again by the launcher that started it. */
export const RESTART_EXIT_CODE = 75;

/** Set by the launcher in the environment of the server it starts. */
export const LAUNCHER_ENV = 'SONN_LAUNCHER';

/** The signals that mean "stop", passed on to the server. */
const STOP_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/**
 * True when this server was started by a launcher that starts it again on `RESTART_EXIT_CODE`.
 *
 * The connection to the launcher is part of it, not only the variable: processes the server
 * starts inherit the variable, and a server whose launcher is gone has nobody to start it again.
 */
export function startedByLauncher(): boolean {
  return process.env[LAUNCHER_ENV] === '1' && process.connected === true;
}

export type LaunchedServer = {
  kill(signal: NodeJS.Signals): void;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
};

export type LauncherDeps = {
  select: () => CoreSelection;
  readPointer: typeof readCorePointer;
  /** The base's own `server.js`, for a selection that names none. */
  baseServer: string;
  start: (server: string) => LaunchedServer;
  onSignal: (signal: NodeJS.Signals, listener: () => void) => void;
  warn: (line: string) => void;
  exit: (code: number) => void;
};

/** The exit status a shell reports for a process that ended this way. */
function exitStatus(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) {
    return code;
  }
  const number = signal ? constants.signals[signal] : undefined;
  return number ? 128 + number : 1;
}

export function superviseCore(deps: LauncherDeps): void {
  let running: LaunchedServer | null = null;
  let stopping = false;

  for (const signal of STOP_SIGNALS) {
    deps.onSignal(signal, () => {
      stopping = true;
      if (running) {
        running.kill(signal);
      } else {
        deps.exit(exitStatus(null, signal));
      }
    });
  }

  const start = (): void => {
    const selected = deps.select();
    if (selected.note) {
      deps.warn(`sonn: ${selected.note}`);
    }
    const server = selected.server ?? deps.baseServer;
    const child = deps.start(server);
    running = child;
    let ended = false;
    const end = (code: number | null, signal: NodeJS.Signals | null, error?: Error): void => {
      if (ended) {
        return;
      }
      ended = true;
      running = null;
      if (error) {
        deps.warn(`sonn: could not start ${server}: ${error.message}`);
        deps.exit(1);
        return;
      }
      if (stopping) {
        deps.exit(exitStatus(code, signal));
        return;
      }
      if (code === RESTART_EXIT_CODE) {
        start();
        return;
      }
      // A version on trial that ended before it was ready has starts left, or the base takes
      // over; selecting again settles which. Without this only a container restart policy got
      // it there, and an installation started with `npm start` stayed down.
      const pointer = deps.readPointer();
      if (code !== 0 && selected.server && pointer?.state === 'pending' && pointer.version === selected.version) {
        deps.warn(`sonn: version ${selected.version} ended before it was ready`);
        start();
        return;
      }
      deps.exit(exitStatus(code, signal));
    };
    child.once('exit', (code, signal) => end(code, signal));
    child.once('error', (error) => end(null, null, error));
  };

  start();
}
