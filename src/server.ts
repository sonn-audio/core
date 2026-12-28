import { assertSupportedNodeVersion } from '@/shared/utils/nodeVersion';
import { createLogger } from '@/shared/logging/logger';
import { createRuntime } from '@/runtime/bootstrap';
import { registerShutdownHandlers } from '@/runtime/shutdown';
import { confirmRunningCore } from '@/shared/coreVersions';
import { startedByLauncher } from '@/shared/coreLauncher';
import { removeRetiredPlayer } from '@/shared/bundleManifest';

assertSupportedNodeVersion();

// The SQLite binding reads the C library from `process.report.getReport()` the first time a database
// is opened. A report looks up the name of every open socket's endpoints, synchronously, so with a
// connection pending to a speaker that is off that one call held the whole process for three minutes
// (#465). Nothing here reads the network part of a report.
(process.report as NodeJS.ProcessReport & { excludeNetwork: boolean }).excludeNetwork = true;

const runtime = createRuntime();
// Before the start, not after it: a start that fails has opened sockets that keep the process
// alive, and the AirPlay receivers listen for SIGTERM, which takes Node's own exit on it away. A
// failed start went on running, with nothing listening and `docker stop` waiting out its timeout
// (#472).
const shutdown = registerShutdownHandlers(runtime);

// A launcher that is gone can no longer stop this server or start it again, and a server left
// running holds the ports the next start needs. A launcher killed with SIGKILL passes nothing on;
// the channel closing is the one thing that says so.
if (startedByLauncher()) {
  process.channel?.unref();
  process.once('disconnect', () => void shutdown());
}

runtime
  .start()
  .then(() => {
    // An update installed this version on trial; having started is what it was waiting for.
    try {
      confirmRunningCore();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      createLogger('Server').warn('could not confirm the running version', { message });
    }
    // After the confirmation, so a core that falls back to the previous one leaves it its player.
    removeRetiredPlayer()
      .then((removed) => {
        if (removed.length) {
          createLogger('Server').info('removed the retired player bundle', { removed });
        }
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        createLogger('Server').warn('could not remove the retired player bundle', { message });
      });
  })
  .catch((error) => {
    const log = createLogger('Server');
    const message = error instanceof Error ? error.message : String(error);
    log.error('fatal bootstrap error', { message });
    // Whatever the log level: a fresh install logs nothing to the console, and a start that failed
    // there said nothing at all (#472).
    process.stderr.write(`sonn could not start: ${message}\n`);
    void shutdown(1);
  });
