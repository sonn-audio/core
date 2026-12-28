const PORT = 8080;
const TIMEOUT_MS = 4000;
/** While it plays a product says something every second. Longer silence is a connection that has gone. */
const SILENCE_MS = 15_000;
const RETRY_MS = 2000;

/** Sets the level of a product, over its own web interface. */
export async function setBeolinkLevel(host: string, level: number): Promise<void> {
  const response = await fetch(`http://${host}:${PORT}/BeoZone/Zone/Sound/Volume/Speaker/Level`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ level }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  await response.arrayBuffer();
  if (!response.ok) throw new Error(`http ${response.status}`);
}

/**
 * Follows the level of a product: once at the start, then at every change. Returns how to stop.
 *
 * Over its web interface, as BeoLink itself only tells the level when it is asked. `host` is read at every
 * attempt, so a product that got another address is found again.
 */
export function followBeolinkLevel(host: () => string | undefined, onLevel: (level: number) => void): () => void {
  let stopped = false;
  let abort = new AbortController();
  let retry: NodeJS.Timeout | null = null;

  const listen = async (address: string): Promise<void> => {
    abort = new AbortController();
    const { signal } = abort;
    let silence = setTimeout(() => abort.abort(), SILENCE_MS);
    try {
      const response = await fetch(`http://${address}:${PORT}/BeoNotify/Notifications`, { signal });
      const decoder = new TextDecoder();
      let rest = '';
      for await (const chunk of response.body ?? []) {
        clearTimeout(silence);
        silence = setTimeout(() => abort.abort(), SILENCE_MS);
        const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
        rest = lines.pop() ?? '';
        for (const line of lines) {
          const level = levelIn(line);
          if (level !== null && !stopped) onLevel(level);
        }
      }
    } finally {
      clearTimeout(silence);
    }
  };
  const run = async (): Promise<void> => {
    const address = host();
    // Out of reach for a moment: the level is followed again when it is back.
    if (address) await listen(address).catch(() => undefined);
    if (!stopped) retry = setTimeout(() => void run(), RETRY_MS);
  };
  void run();

  return () => {
    stopped = true;
    if (retry) clearTimeout(retry);
    abort.abort();
  };
}

function levelIn(line: string): number | null {
  if (!line.includes('"VOLUME"')) return null;
  try {
    const { notification } = JSON.parse(line) as { notification?: { type?: string; data?: { speaker?: { level?: unknown } } } };
    const level = notification?.type === 'VOLUME' ? notification.data?.speaker?.level : null;
    return typeof level === 'number' ? level : null;
  } catch {
    return null;
  }
}
