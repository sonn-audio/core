import { promises as fs } from 'node:fs';
import path from 'node:path';
import { alertsDataDir, shippedAlertsDir } from '@/shared/paths';
import type { ComponentLogger } from '@/shared/logging/logger';

const MARKER = '.moved-from-public';
const WRITTEN_SUBDIRS = ['cache', 'Event_Sounds'] as const;
const BACKUP_SUBDIR = 'original';

/**
 * Brings alert files an older version wrote under `public/alerts` over to the data directory.
 *
 * That version kept rendered clips and uploaded sounds beside the shipped ones, and replaced a
 * shipped sound by overwriting it, with the shipped file set aside in `original/`. Nothing is
 * written there any more, so what is found there is taken over once: clips and uploads as they
 * are, and an overwritten sound as the replacement it is, with the shipped file put back.
 *
 * It runs once per data directory. An installation whose `public/` cannot be cleaned up would
 * otherwise have a reverted sound come back on every start.
 */
export async function moveLegacyAlertFiles(log: ComponentLogger): Promise<void> {
  const marker = alertsDataDir(MARKER);
  if (await exists(marker)) {
    return;
  }
  const legacy = shippedAlertsDir();
  let moved = 0;
  try {
    for (const sub of WRITTEN_SUBDIRS) {
      const from = path.join(legacy, sub);
      if (!(await exists(from))) {
        continue;
      }
      await fs.mkdir(alertsDataDir(sub), { recursive: true });
      await fs.cp(from, alertsDataDir(sub), { recursive: true, force: false, errorOnExist: false });
      moved += 1;
      await fs.rm(from, { recursive: true, force: true }).catch(() => undefined);
    }

    const backups = path.join(legacy, BACKUP_SUBDIR);
    for (const name of await listFiles(backups)) {
      const replaced = path.join(legacy, name);
      if (await exists(replaced)) {
        await fs.mkdir(alertsDataDir(), { recursive: true });
        await fs.copyFile(replaced, alertsDataDir(name), fs.constants.COPYFILE_EXCL).catch(() => undefined);
        moved += 1;
      }
      await fs.copyFile(path.join(backups, name), replaced).catch(() => undefined);
    }
    await fs.rm(backups, { recursive: true, force: true }).catch(() => undefined);

    await fs.mkdir(alertsDataDir(), { recursive: true });
    await fs.writeFile(marker, '');
    if (moved > 0) {
      log.info('alert files moved to the data directory', { from: legacy, to: alertsDataDir() });
    }
  } catch (error) {
    log.warn('alert files could not be moved to the data directory', {
      from: legacy,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function listFiles(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}
