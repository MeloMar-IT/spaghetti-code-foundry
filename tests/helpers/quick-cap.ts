import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, extname, relative, sep } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/**
 * The cap on `vitest run --changed` (the quick tests inside a story). A change to a central file selects most of the
 * suite, and the full suite runs anyway on the merge into develop. Above the cap only the tests close to the change run.
 */
export const QUICK_CAP = 150;

/** The slowest end-to-end files: above the cap they run only when they, or the file they are named after, changed. */
export const SLOW_TESTS = ["deliver", "gitflow-hotfix", "gitflow", "pipeline", "self-repair-incidents", "watch"].map((n) => `tests/${n}.test.ts`);

/** 0: the test itself changed. 1: it is named after a changed file. 2: it imports or names one. 3: neither. */
export function closeness(test: string, text: () => string, changed: string[]): number {
  if (changed.includes(test)) return 0;
  const name = basename(test).replace(/\.test\.ts$/, "");
  const stems = changed.map((f) => basename(f, extname(f)));
  if (stems.some((s) => name === s || name.startsWith(`${s}-`))) return 1;
  const body = text();
  // Code is imported as folder/name.js; scripts, tools and fixtures are named by their file name.
  const marks = changed.map((f) => (extname(f) === ".ts" ? `${basename(dirname(f))}/${basename(f, ".ts")}.js` : basename(f)));
  return marks.some((m) => body.includes(m)) ? 2 : 3;
}

/** The test files to run, the closest first. Up to the cap the selection stays as it is. */
export function capTests(selected: string[], changed: string[], read: (test: string) => string, cap = QUICK_CAP): string[] {
  if (cap <= 0 || selected.length <= cap) return selected;
  const ranked = selected
    .map((test) => ({ test, rank: closeness(test, () => read(test), changed) }))
    .sort((a, b) => a.rank - b.rank || a.test.localeCompare(b.test));
  const close = ranked.filter((r) => r.rank < (SLOW_TESTS.includes(r.test) ? 2 : 3));
  // Nothing is close (a change to the project setup): a first part of the suite still says that the tests start.
  const picked = close.length ? close : ranked.filter((r) => !SLOW_TESTS.includes(r.test));
  return picked.slice(0, cap).map((r) => r.test);
}

/** What `--changed` compares: the uncommitted files, and with a ref also the commits since it. */
export function changedFiles(changed: boolean | string, root: string): string[] {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  const files = [...git("diff", "--name-only", "-z", "--no-renames", "HEAD"), ...git("ls-files", "-z", "--others", "--exclude-standard")];
  if (typeof changed === "string") files.push(...git("diff", "--name-only", "-z", "--no-renames", "--end-of-options", `${changed}...HEAD`));
  return [...new Set(files)];
}

export class CappedSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return super.sort(this.capped(files));
  }

  private capped(files: TestSpecification[]): TestSpecification[] {
    const { changed, root } = this.ctx.config;
    const cap = Number(process.env.SCF_QUICK_CAP ?? QUICK_CAP);
    if (!changed || !(cap > 0) || files.length <= cap) return files;
    const name = (f: TestSpecification) => relative(root, f.moduleId).split(sep).join("/");
    let touched: string[];
    try {
      touched = changedFiles(changed, root);
    } catch {
      return files; // without git nothing says what is close: run them all
    }
    const keep = new Set(capTests(files.map(name), touched, (t) => readFileSync(`${root}/${t}`, "utf8"), cap));
    console.log(`quick tests: the change selects ${files.length} test files. Running the ${keep.size} closest to it; the full suite runs on the merge into develop.`);
    return files.filter((f) => keep.has(name(f)));
  }
}
