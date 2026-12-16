import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { RUN_ID_RE } from "../engine/state.js";
import { ContainerRefusal } from "./args.js";
import { seedNpmCache } from "./cacache.js";
import { type RegistryLookup, npmRegistryLookup } from "./npm-registry.js";
import { clearMergeTemp, mergeNpmCache } from "./package-cache-merge.js";
import { packageCacheDir } from "./requests.js";

/**
 * The package cache of the run containers (#1455). The shared folder is mounted read-only into every run container; each run
 * writes to a folder of its own. When the container is removed, the folder is moved to `pending` at once and merged into the
 * shared one outside the request, one merge at a time. A start never waits for a merge.
 */

export const MERGE_BUDGET_MS = 5 * 60_000;
const PENDING_RE = /^(.+)-[0-9a-f]{8}$/;

export interface PackageCacheOptions {
  dataDir: string;
  registry?: RegistryLookup;
  log: (line: string) => void;
  signal: AbortSignal;
  onMerged?: (runId: string) => void;
  budgetMs?: number;
}

function realFolder(p: string): boolean {
  try {
    const s = lstatSync(p);
    return s.isDirectory() && !s.isSymbolicLink();
  } catch {
    return false;
  }
}

export class PackageCache {
  private closed = false;
  private chain: Promise<void> = Promise.resolve();
  private readonly tracked = new Set<Promise<unknown>>();
  private readonly scheduled = new Set<string>();
  private readonly registry: RegistryLookup;
  private readonly base: string;

  constructor(private readonly o: PackageCacheOptions) {
    this.registry = o.registry ?? npmRegistryLookup();
    this.base = packageCacheDir(o.dataDir);
  }

  private get shared(): string {
    return join(this.base, "shared");
  }
  private get runs(): string {
    return join(this.base, "runs");
  }
  private get pending(): string {
    return join(this.base, "pending");
  }

  /** Makes the folders (real folders only; a link or a file in their place is refused). */
  private ensureBase(): void {
    mkdirSync(this.base, { recursive: true, mode: 0o700 });
    for (const dir of [this.base, this.shared, this.runs, this.pending]) {
      if (dir !== this.base) mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!realFolder(dir)) throw new ContainerRefusal("the package cache folder is not a real folder");
    }
  }

  private track(p: Promise<unknown>): void {
    this.tracked.add(p);
    const done = (): void => void this.tracked.delete(p);
    void p.then(done, done);
  }

  /** Moves a folder of a run to `pending` and queues its merge. A link or a file in its place is removed. */
  private retire(runId: string, dir: string): void {
    if (!realFolder(dir)) {
      rmSync(dir, { recursive: true, force: true }); // a link is removed, not followed
      return;
    }
    const target = join(this.pending, `${runId}-${randomBytes(4).toString("hex")}`);
    renameSync(dir, target);
    this.schedule(runId, target);
  }

  private schedule(runId: string, dir: string): void {
    if (this.closed || this.scheduled.has(dir)) return;
    this.scheduled.add(dir);
    const next = this.chain.then(() => this.merge(runId, dir));
    this.chain = next.catch(() => undefined);
    this.track(this.chain);
  }

  private async merge(runId: string, dir: string): Promise<void> {
    const signal = this.o.signal;
    try {
      if (signal.aborted) return;
      await mergeNpmCache({ runId, runRoot: dir, sharedRoot: this.shared, registry: this.registry, signal, budgetMs: this.o.budgetMs ?? MERGE_BUDGET_MS, log: this.o.log });
      if (signal.aborted) return; // cut off: the folder stays for the next start
      await rm(dir, { recursive: true, force: true });
      this.o.onMerged?.(runId);
    } catch (e) {
      if (signal.aborted) return;
      this.o.log(`could not merge the npm cache of run ${runId}: ${e instanceof Error ? e.message : String(e)}`);
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    } finally {
      this.scheduled.delete(dir);
    }
  }

  /** The run's own cache folder, empty and filled from the shared cache. A folder left over from before is merged, not reused. */
  async prepare(runId: string): Promise<void> {
    if (this.closed || this.o.signal.aborted) throw new ContainerRefusal("the service is closing");
    if (!RUN_ID_RE.test(runId)) throw new ContainerRefusal("not a valid run id");
    this.ensureBase();
    const dir = join(this.runs, runId);
    try {
      lstatSync(dir);
      this.retire(runId, dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    mkdirSync(dir, { mode: 0o700 });
    const seeding = seedNpmCache(this.shared, dir, this.o.signal);
    this.track(seeding);
    await seeding;
  }

  /** The container of the run is gone: its folder is merged outside the request. */
  release(runId: string): void {
    if (this.closed) return;
    const dir = join(this.runs, runId);
    try {
      lstatSync(dir);
      this.ensureBase();
      this.retire(runId, dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      this.o.log(`could not keep the npm cache of run ${runId} for its merge: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** At start-up: merges every folder of a run that is not in `keep` (its container may still exist) and every pending one. */
  releaseLeftovers(keep: ReadonlySet<string>): void {
    if (this.closed) return;
    try {
      this.ensureBase();
      // before any merge of this start-up: a temp file of a cut-off merge is removed, never one that is in use
      this.chain = this.chain.then(() => clearMergeTemp(this.shared));
      this.track(this.chain);
      for (const id of readdirSync(this.runs)) {
        if (RUN_ID_RE.test(id) && !keep.has(id)) this.retire(id, join(this.runs, id));
      }
      for (const name of readdirSync(this.pending)) {
        const m = PENDING_RE.exec(name);
        const id = m?.[1];
        if (id !== undefined && RUN_ID_RE.test(id) && realFolder(join(this.pending, name))) this.schedule(id, join(this.pending, name));
      }
    } catch (e) {
      this.o.log(`could not look at the package cache folders: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Stops new merges and waits until the running ones have stopped (the caller aborts the signal first). */
  async close(): Promise<void> {
    this.closed = true;
    while (this.tracked.size > 0) await Promise.allSettled([...this.tracked]);
  }
}
