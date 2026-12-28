import type {
  QueueFiles,
  StoredQueueItems,
  StoredQueueState,
} from '@/application/zones/queue/queuePersistence';
import { readdir, unlink } from 'node:fs/promises';
import { bestEffort } from '@/shared/bestEffort';
import { readJson, resolveDataDir, writeJson } from '@/shared/utils/file';

function queueFile(zoneId: number, part: 'items' | 'state'): string {
  return resolveDataDir('queues', `${zoneId}.${part}.json`);
}

/**
 * Every zone's queue gone from `data/queues`. A queue is kept by the zone's number, and a new room
 * that gets a number back would otherwise start with the queue of the room that had it.
 */
export async function clearAllQueueFiles(): Promise<void> {
  // An unreadable or missing directory has no queues in it.
  const entries = await bestEffort(() => readdir(resolveDataDir('queues')), { fallback: [] as string[] });
  await Promise.all(
    entries
      .filter((entry) => entry.endsWith('.json'))
      .map((entry) => bestEffort(() => unlink(resolveDataDir('queues', entry)), { fallback: undefined })),
  );
}

/** Zone queues as two JSON files per zone under `data/queues`. */
export function createQueueFiles(): QueueFiles {
  return {
    readItems: async (zoneId) => (await readJson<StoredQueueItems>(queueFile(zoneId, 'items'))) ?? null,
    readState: async (zoneId) => (await readJson<StoredQueueState>(queueFile(zoneId, 'state'))) ?? null,
    writeItems: (zoneId, data) => writeJson(queueFile(zoneId, 'items'), data),
    writeState: (zoneId, data) => writeJson(queueFile(zoneId, 'state'), data),
  };
}
