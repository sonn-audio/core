/**
 * Wait for `promise` to settle, at most `ms`. Never rejects: a caller that waits only to give
 * something a chance to finish goes on either way, and the timer does not keep the process alive.
 */
export async function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | null = null;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  try {
    await Promise.race([promise.then(() => undefined, () => undefined), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
