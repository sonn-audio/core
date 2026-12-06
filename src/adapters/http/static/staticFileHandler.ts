import fsp from 'node:fs/promises';
import type { Stats } from 'node:fs';
import path from 'node:path';
import type { ServerResponse } from 'node:http';
import { createLogger } from '@/shared/logging/logger';
import { getMimeType } from '@/adapters/http/utils/mimeTypes';

/**
 * Serves sanitized static files from the configured public directory.
 *
 * The public directory ships with the code and is not written to. A path prefix can be given
 * a second directory, which is how a file the server wrote itself is served under the same URL
 * as the shipped ones.
 */
export interface StaticOverlay {
  /** First path segment the overlay applies to, e.g. `alerts`. */
  prefix: string;
  /**
   * The directory to serve the prefix from. A function is asked on every request, for a
   * directory that can change while the server runs.
   */
  dir: string | (() => string);
  /**
   * `files`: a file found here is served, any other falls through to the public directory.
   * `whole`: the prefix is served from here and nothing falls through. For a build whose files
   * belong together, where a file of one build beside the files of another is a broken page.
   */
  mode: 'files' | 'whole';
}

export class StaticFileHandler {
  private readonly log = createLogger('Http', 'Static');
  private readonly baseDir: string;
  private readonly overlays: StaticOverlay[];

  constructor(publicDir: string, overlays: StaticOverlay[] = []) {
    this.baseDir = path.resolve(publicDir);
    this.overlays = overlays;
  }

  public async handle(pathname: string, res: ServerResponse): Promise<void> {
    const relative = pathname.replace(/^\//, '') || 'index.html';
    const resolved = this.resolve(relative);
    if (!resolved) {
      this.send(res, 403, 'Forbidden');
      return;
    }

    let target = resolved;
    let stats = await this.safeStat(target);

    const overlaid = this.resolveOverlay(relative);
    if (overlaid) {
      const overlaidStats = await this.safeStat(overlaid.target);
      if (overlaid.mode === 'whole' || overlaidStats?.isFile()) {
        target = overlaid.target;
        stats = overlaidStats;
      }
    }

    if (stats?.isDirectory()) {
      target = path.join(target, 'index.html');
      stats = await this.safeStat(target);
    }

    if (!stats) {
      this.send(res, 404, 'Not Found');
      return;
    }

    try {
      const data = await fsp.readFile(target);
      res.writeHead(200, {
        'Content-Type': getMimeType(target),
        'Cache-Control': this.cacheControlFor(relative, target),
      });
      res.end(data);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log.error('static file read failed', { message });
      this.send(res, 500, 'Static file error');
    }
  }

  private resolve(relative: string): string | null {
    const absolute = path.resolve(this.baseDir, relative);
    const normalizedBase = this.baseDir.endsWith(path.sep)
      ? this.baseDir
      : `${this.baseDir}${path.sep}`;

    if (absolute !== this.baseDir && !absolute.startsWith(normalizedBase)) {
      this.log.warn('blocked static path traversal', { absolute });
      return null;
    }

    return absolute;
  }

  private resolveOverlay(relative: string): { target: string; mode: StaticOverlay['mode'] } | null {
    for (const overlay of this.overlays) {
      if (relative !== overlay.prefix && !relative.startsWith(`${overlay.prefix}/`)) {
        continue;
      }
      const dir = path.resolve(typeof overlay.dir === 'function' ? overlay.dir() : overlay.dir);
      // A `whole` overlay that points at the public directory's own copy is no overlay.
      if (dir === path.join(this.baseDir, overlay.prefix)) {
        return null;
      }
      const target = path.resolve(dir, relative.slice(overlay.prefix.length + 1));
      if (target !== dir && !target.startsWith(`${dir}${path.sep}`)) {
        return null;
      }
      return { target, mode: overlay.mode };
    }
    return null;
  }

  private async safeStat(filePath: string): Promise<Stats | null> {
    try {
      return await fsp.stat(filePath);
    } catch {
      return null;
    }
  }

  private cacheControlFor(relativePath: string, absolutePath: string): string {
    const normalized = relativePath.toLowerCase();
    if (absolutePath.endsWith('.html')) {
      return 'no-cache, no-store, must-revalidate';
    }
    if (normalized.includes('/assets/')) {
      return 'public, max-age=31536000, immutable';
    }
    return 'public, max-age=3600';
  }

  private send(res: ServerResponse, code: number, message: string): void {
    res.writeHead(code, { 'Content-Type': 'text/plain' });
    res.end(message);
  }
}
