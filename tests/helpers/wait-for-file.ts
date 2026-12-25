import { existsSync, watch } from "node:fs";

/**
 * Resolves when `file` exists. The folder is watched, so no polling timer is used.
 * Rejects when `ended` resolves first (the tool is gone and nothing will write the file), on a watcher error, or after
 * `boundMs`, which is only a failure bound so a wait that never ends fails the test instead of hanging it.
 */
export function waitForFile(file: string, ended: Promise<unknown> | undefined, folder: string, boundMs = 30_000): Promise<void> {
  return new Promise<void>((ok, fail) => {
    let over = false;
    let bound: NodeJS.Timeout | undefined;
    let w: ReturnType<typeof watch> | undefined;
    const finish = (e?: Error): void => {
      if (over) return;
      over = true;
      if (bound !== undefined) clearTimeout(bound);
      w?.close();
      if (e) fail(e);
      else ok();
    };
    bound = setTimeout(() => finish(new Error(`${file} did not appear within ${boundMs} ms`)), boundMs);
    w = watch(folder, () => {
      if (existsSync(file)) finish();
    });
    w.on("error", (e) => finish(e));
    // when the tool has ended and the file is still missing, nothing will write it
    ended?.then(
      (code) => {
        if (!existsSync(file)) finish(new Error(`the tool ended (exit ${String(code)}) before its git started`));
      },
      (e: unknown) => finish(e instanceof Error ? e : new Error(String(e))),
    );
    // the file may have appeared before the watcher was ready: no event would come then
    if (existsSync(file)) finish();
  });
}
