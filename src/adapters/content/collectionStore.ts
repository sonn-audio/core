/**
 * Where the collection index rests between restarts.
 *
 * One JSON file per service. A file per service because that is the unit that is replaced: a
 * service is read through from start to end and its shelf swapped whole, so there is never a
 * row to update in place — which is the case a database is for, and this is not it.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

import type { CollectionKind } from '@/domain/media/collection';
import { createLogger } from '@/shared/logging/logger';
import { resolveDataDir } from '@/shared/utils/file';

const log = createLogger('Content', 'CollectionStore');

/** Bumped when a stored shelf can no longer be read as the current shape. */
const SHELF_VERSION = 1;

/** One collected item, reduced to what a listing shows and what it takes to open or play it. */
export type CollectionEntry = {
  kind: CollectionKind;
  /** Folder id of a container; empty for something that is only played. */
  id: string;
  audiopath: string;
  name: string;
  artist: string;
  album: string;
  coverurl: string;
  animatedCoverUrl?: string;
  /** Seconds; 0 when unknown. */
  duration: number;
  /** When the listener added it, in epoch milliseconds; absent when the service does not say. */
  addedAt?: number;
};

/** Everything one service holds, as it was when the service was last read through. */
export type CollectionShelf = {
  service: string;
  /** When the read that produced this finished, in epoch milliseconds. */
  readAt: number;
  /** True when a folder was longer than is kept, so the shelf is the start of it. */
  truncated: boolean;
  entries: CollectionEntry[];
};

export interface CollectionStore {
  load(): Promise<CollectionShelf[]>;
  save(shelf: CollectionShelf): Promise<void>;
  remove(service: string): Promise<void>;
}

export class FileCollectionStore implements CollectionStore {
  private readonly dir: string;

  public constructor(options: { dir?: string } = {}) {
    this.dir = options.dir ?? resolveDataDir('collection');
  }

  /** A service key can hold a colon (`spotify:account`), which a file name on Windows cannot. */
  private fileFor(service: string): string {
    return path.join(this.dir, `${encodeURIComponent(service)}.json`);
  }

  public async load(): Promise<CollectionShelf[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.dir);
    } catch {
      // No directory is a collection nobody has asked for yet.
      return [];
    }
    const shelves: CollectionShelf[] = [];
    for (const name of names.filter((entry) => entry.endsWith('.json'))) {
      try {
        const parsed = JSON.parse(await fs.readFile(path.join(this.dir, name), 'utf-8')) as {
          version?: number;
          shelf?: CollectionShelf;
        };
        if (parsed.version === SHELF_VERSION && parsed.shelf && Array.isArray(parsed.shelf.entries)) {
          shelves.push(parsed.shelf);
        }
      } catch (error) {
        // A shelf that will not read is read from the service again; nothing is lost but time.
        log.warn('stored shelf unreadable', {
          file: name,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return shelves;
  }

  public async save(shelf: CollectionShelf): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    const target = this.fileFor(shelf.service);
    // Written beside and renamed over, so a restart mid-write leaves the old shelf, not half a one.
    const partial = `${target}.partial`;
    await fs.writeFile(partial, JSON.stringify({ version: SHELF_VERSION, shelf }), 'utf-8');
    await fs.rename(partial, target);
  }

  public async remove(service: string): Promise<void> {
    await fs.rm(this.fileFor(service), { force: true });
  }
}
