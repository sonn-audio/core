/**
 * Readers for the config the Miniserver pushes in `audio/cfg/setconfig`.
 *
 * The payload is `[{ "<AUDIOSERVER-MAC>": { extensions: [...], players: [...] } }]`, and it is
 * typed `unknown` because it is whatever the Miniserver sent. Everything here narrows
 * defensively and returns nothing rather than guessing.
 */

function audioserverSection(raw: unknown): Record<string, unknown> | null {
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (!first || typeof first !== 'object') {
    return null;
  }
  const section = Object.values(first as Record<string, unknown>)[0];
  return section && typeof section === 'object' ? (section as Record<string, unknown>) : null;
}

/**
 * The extension descriptors exactly as the Miniserver wrote them, or `null` when it has not
 * pushed a config yet.
 */
export function miniserverExtensions(raw: unknown): unknown[] | null {
  const extensions = audioserverSection(raw)?.extensions;
  return Array.isArray(extensions) ? extensions : null;
}

/** Every `<MAC>#<channel>` the Miniserver placed a player on, in the order it listed them. */
export function miniserverChannelIds(raw: unknown): string[] {
  const players = audioserverSection(raw)?.players;
  if (!Array.isArray(players)) {
    return [];
  }
  const ids: string[] = [];
  for (const player of players) {
    const outputs = (player as { outputs?: unknown } | null)?.outputs;
    if (!Array.isArray(outputs)) {
      continue;
    }
    for (const output of outputs) {
      const channels = (output as { channels?: unknown } | null)?.channels;
      if (!Array.isArray(channels)) {
        continue;
      }
      for (const channel of channels) {
        const id = (channel as { id?: unknown } | null)?.id;
        if (typeof id === 'string' && id && !ids.includes(id)) {
          ids.push(id);
        }
      }
    }
  }
  return ids;
}
