/**
 * The settings the host fixes from outside.
 *
 * An environment variable wins over what is saved, so the admin screen can show a setting that
 * does nothing when changed, or miss one entirely: a Miniserver named by the host never shows
 * the pairing step, a log level floor keeps writing whatever is chosen. Whoever looks at the
 * server should be able to see that, and where it comes from, without reading the compose file.
 */

export interface HostSetting {
  /** The variable's name, which is what one searches the compose file for. */
  env: string;
  /** What it is set to; a secret is only said to be set. */
  value: string;
}

/** Every variable this server honours, and whether its value may be shown. */
const HONOURED: Array<{ env: string; secret?: boolean }> = [
  { env: 'SONN_LOXONE_MINISERVER' },
  { env: 'SONN_LOG_LEVEL' },
  { env: 'SONN_DATA_DIR' },
  { env: 'SERVER_RELEASE_CHANNEL' },
  { env: 'ADMINUI_RELEASE' },
  { env: 'ADMINUI_DIST_URL' },
  { env: 'PLAYER_RELEASE' },
  { env: 'PLAYER_DIST_URL' },
  { env: 'SONN_TIDAL_CLIENT_ID' },
  { env: 'SONN_TIDAL_CLIENT_SECRET', secret: true },
  { env: 'YTDLP_BIN' },
  { env: 'LOX_DEPLOYMENT' },
  { env: 'LOX_RESTART_SUPERVISED' },
];

export function readHostSettings(env: Record<string, string | undefined> = process.env): HostSetting[] {
  const set: HostSetting[] = [];
  for (const entry of HONOURED) {
    const value = (env[entry.env] ?? '').trim();
    if (!value) continue;
    set.push({ env: entry.env, value: entry.secret ? '' : value });
  }
  return set;
}
