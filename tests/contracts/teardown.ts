// Bounded cleanup for a test that may have left something hanging (#1609).

/** The result of `p`, or a rejection that names `what` when it did not settle within `ms`. Clears its timer. */
export async function within<T>(p: T | Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

export type CleanupStage = readonly [name: string, run: () => unknown];

/**
 * Runs every stage in order, each for at most `ms`. A stage that throws, rejects or hangs never stops the later ones, and
 * nothing is thrown: the failures are returned, so they cannot replace the error of the test body.
 */
export async function tearDown(stages: readonly CleanupStage[], ms: number): Promise<string[]> {
  const failures: string[] = [];
  for (const [name, run] of stages) {
    try {
      await within(run(), ms, name);
    } catch (e) {
      failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return failures;
}
