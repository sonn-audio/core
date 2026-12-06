import { mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import { alertsDataDir } from '@/shared/paths';

export interface AlertFileInfo {
  id: string;
  filename: string;
  url: string;
  hasBackup: boolean;
}

export const ALERT_FILE_MAP: Record<string, string> = {
  alarm: 'alarm.mp3',
  firealarm: 'firealarm.mp3',
  bell: 'bell.mp3',
  buzzer: 'buzzer.mp3',
  wecker: 'buzzer.mp3',
  clock: 'buzzer.mp3',
};

/**
 * A replaced alert sound is a file of the same name in the data directory, which a read takes
 * before the shipped one (see `shared/paths`). The shipped file is never written, so there is
 * nothing to back up: `hasBackup` says a replacement exists, and reverting removes it.
 */
export async function listAlertFiles(): Promise<AlertFileInfo[]> {
  const entries = Object.entries(ALERT_FILE_MAP);
  const items = await Promise.all(
    entries.map(async ([id, filename]) => {
      const hasBackup = await fileExists(alertsDataDir(filename));
      return {
        id,
        filename,
        url: `/alerts/${filename}`,
        hasBackup,
      };
    }),
  );
  return items;
}

export async function updateAlertFile(id: string, base64Data: string): Promise<void> {
  const filename = ALERT_FILE_MAP[id];
  if (!filename) {
    throw new Error('unknown-alert-id');
  }
  if (!base64Data) {
    throw new Error('missing-alert-data');
  }

  const buffer = Buffer.from(base64Data, 'base64');
  await mkdir(alertsDataDir(), { recursive: true });
  await writeFile(alertsDataDir(filename), buffer);
}

export async function revertAlertFile(id: string): Promise<void> {
  const filename = ALERT_FILE_MAP[id];
  if (!filename) {
    throw new Error('unknown-alert-id');
  }
  const replacement = alertsDataDir(filename);
  if (!(await fileExists(replacement))) {
    throw new Error('no-alert-backup');
  }
  await unlink(replacement);
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stats = await stat(filePath);
    return stats.isFile();
  } catch {
    return false;
  }
}
