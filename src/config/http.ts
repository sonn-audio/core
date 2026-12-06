import path from 'node:path';
import type { EnvironmentConfig } from '@/config/environment';
import { dataDir, installDir } from '@/shared/paths';

/**
 * Runtime options for the HTTP gateway.
 */
export interface HttpServerConfig {
  port: number;
  host: string;
  publicDir: string;
  musicDir: string;
}

/**
 * Creates the HTTP gateway configuration from environment settings.
 */
export function buildHttpServerConfig(env: EnvironmentConfig): HttpServerConfig {
  return {
    port: env.httpPort,
    host: env.httpHost,
    publicDir: resolveDir(installDir('public')),
    musicDir: resolveDir(dataDir('music')),
  };
}

function resolveDir(dir: string): string {
  return path.resolve(dir);
}
