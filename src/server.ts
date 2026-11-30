import { assertSupportedNodeVersion } from '@/shared/utils/nodeVersion';
import { createLogger } from '@/shared/logging/logger';
import { createRuntime } from '@/runtime/bootstrap';
import { registerShutdownHandlers } from '@/runtime/shutdown';

assertSupportedNodeVersion();

// The SQLite binding reads the C library from `process.report.getReport()` the first time a database
// is opened. A report looks up the name of every open socket's endpoints, synchronously, so with a
// connection pending to a speaker that is off that one call held the whole process for three minutes
// (#465). Nothing here reads the network part of a report.
(process.report as NodeJS.ProcessReport & { excludeNetwork: boolean }).excludeNetwork = true;

const runtime = createRuntime();

runtime
  .start()
  .then(() => registerShutdownHandlers(runtime))
  .catch((error) => {
    const log = createLogger('Server');
    const message = error instanceof Error ? error.message : String(error);
    log.error('fatal bootstrap error', { message });
    process.exitCode = 1;
  });
