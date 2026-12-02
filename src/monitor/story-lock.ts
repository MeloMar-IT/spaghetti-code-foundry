/** The end of the line of each repository (lower case). */
const tails = new Map<string, Promise<unknown>>();

/**
 * Runs `fn` after every earlier call for the same repository has ended. Making a story is "look, then create": two that run
 * at once would both create one. Holds within this process only.
 */
export function withStoryLock<T>(target: string, fn: () => Promise<T>): Promise<T> {
  const key = target.toLowerCase();
  const run = (tails.get(key) ?? Promise.resolve()).then(fn);
  tails.set(key, run.catch(() => undefined));
  return run;
}
