import { readdir, unlink } from 'node:fs/promises';
import { ensureDir, readOrDefaultJson, resolveDataDir, writeJson } from '@/shared/utils/file';
import { bestEffort } from '@/shared/bestEffort';

export interface RecentStoreFile {
  ts: number;
  items: RecentItem[];
}

export interface RecentItem {
  audiopath: string;
  coverurl: string;
  owner: string;
  owner_id: string;
  service: string;
  serviceType: number;
  title: string;
  name?: string;
  type: number;
  album?: string;
  artist?: string;
  /**
   * Unix milliseconds when this last started in the zone. Absent on an entry written before the
   * time was kept: the list's own order is all such an entry knows.
   */
  playedAt?: number;
  // Extra fields the native client's recently-played schema discriminates on.
  // Added on read (normalizeForClient), mirroring the browse/search item shape
  // the client already accepts, so recents items pass the strict item union.
  id?: string;
  tag?: string;
  thumbnail?: string;
  station?: string;
  contentType?: string;
}

const RECENTS_DIR = resolveDataDir('recents');

// Ephemeral browser zones (id >= 9000) share one "recent" store — their per-tab
// ids are not persisted, so per-id files would leak between browsers on restart.
const BROWSER_ZONE_BASE = 9000;
function storeKey(zoneId: number): string {
  return zoneId >= BROWSER_ZONE_BASE ? 'browser' : String(zoneId);
}

function filePath(zoneId: number): string {
  return resolveDataDir('recents', `${storeKey(zoneId)}.json`);
}

function defaultRecents(): RecentStoreFile {
  return { ts: 0, items: [] };
}

export async function loadRecents(zoneId: number): Promise<RecentStoreFile> {
  await ensureDir(RECENTS_DIR);
  return readOrDefaultJson(filePath(zoneId), defaultRecents(), true);
}

export async function saveRecents(zoneId: number, data: RecentStoreFile): Promise<void> {
  await ensureDir(RECENTS_DIR);
  await writeJson(filePath(zoneId), data);
}

export async function clearAllRecents(): Promise<void> {
  await ensureDir(RECENTS_DIR);
  // Best-effort cleanup; treat unreadable directory as empty.
  const entries = await bestEffort(() => readdir(RECENTS_DIR), { fallback: [] });
  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.endsWith('.json')) return;
      const target = resolveDataDir('recents', entry);
      // Best-effort cleanup; missing files are ignored.
      await bestEffort(() => unlink(target), { fallback: undefined });
    }),
  );
}
