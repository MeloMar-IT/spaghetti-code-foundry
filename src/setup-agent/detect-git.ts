/**
 * Branches of a repository, read from the git files. Starts no process. Never follows a symlink: every folder
 * below refs/ is checked with lstat before it is entered, and every file is opened with O_NOFOLLOW.
 */
import { lstatSync, opendirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { readRegular } from "../skills/package.js";
import { safeBranch } from "./detect-rules.js";

export interface Branches {
  git: boolean;
  current: string | null;
  detached: boolean;
  default: string | null;
  local: string[];
  remote: string[];
}

export interface GitLimits {
  refs: number;
  gitVisits: number;
  packedRefsBytes: number;
  totalBytes: number;
  depth: number;
}

/** Bytes read so far, shared with the caller so git files count against the same budget as manifests. */
export interface ByteBudget {
  used: number;
  truncated: boolean;
}

/** A budget with nothing read yet. */
const newBudget = (): ByteBudget => ({ used: 0, truncated: false });

export const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const decoder = new TextDecoder("utf-8", { fatal: true });
const REF_DEPTH = 10;
const SMALL = 4096;

/** Reads a small regular file as text. Returns undefined for anything that goes wrong; never throws. */
export function guardedRead(path: string, limit: number, budget: ByteBudget, totalBytes: number): string | undefined {
  try {
    if (budget.used >= totalBytes) {
      budget.truncated = true;
      return undefined;
    }
    const r = readRegular(path, Math.min(limit, totalBytes - budget.used));
    if (typeof r === "string") {
      if (r === "large") budget.truncated = true;
      return undefined;
    }
    budget.used += r.length;
    if (r.includes(0)) return undefined;
    return decoder.decode(r);
  } catch {
    return undefined;
  }
}

function realDir(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

const ONE_LINE = /^[^\u0000-\u001f\u007f]{1,4096}$/;

/** `gitdir: <path>` (or a bare path in commondir) as one safe line, or undefined. */
function oneLine(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const line = text.replace(/\r?\n$/, "");
  return ONE_LINE.test(line) ? line : undefined;
}

/** Where HEAD and the refs live: the git folder, and the common folder (the same, except for a worktree). */
function resolveGit(root: string, budget: ByteBudget, L: GitLimits): { gitDir: string; common: string } | undefined {
  const dot = join(root, ".git");
  let st;
  try {
    st = lstatSync(dot);
  } catch {
    return undefined;
  }
  let gitDir: string | undefined;
  if (st.isDirectory() && !st.isSymbolicLink()) gitDir = dot;
  else if (st.isFile()) {
    const line = oneLine(guardedRead(dot, SMALL, budget, L.totalBytes));
    const m = line === undefined ? null : /^gitdir:\s*(\S.*)$/.exec(line);
    if (m?.[1]) gitDir = isAbsolute(m[1]) ? m[1] : resolve(root, m[1]);
  }
  if (!gitDir || !realDir(gitDir)) return undefined;
  let common = gitDir;
  const cd = oneLine(guardedRead(join(gitDir, "commondir"), SMALL, budget, L.totalBytes));
  if (cd !== undefined) {
    const c = isAbsolute(cd) ? cd : resolve(gitDir, cd);
    if (realDir(c)) common = c;
  }
  return { gitDir, common };
}

/** Collects branch names below `base` (refs/heads or refs/remotes) into `out`. Bounded by visits, depth and refs. */
function walkRefs(base: string, out: Set<string>, state: { visits: number; refs: boolean }, L: GitLimits): void {
  if (!realDir(base)) return;
  const stack: { dir: string; prefix: string; depth: number }[] = [{ dir: base, prefix: "", depth: 0 }];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let d;
    try {
      d = opendirSync(cur.dir);
    } catch {
      continue;
    }
    try {
      for (let e = d.readSync(); e; e = d.readSync()) {
        if (++state.visits > L.gitVisits) {
          state.refs = true;
          return;
        }
        const rel = cur.prefix ? `${cur.prefix}/${e.name}` : e.name;
        let st;
        try {
          st = lstatSync(join(cur.dir, e.name));
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          if (cur.depth + 1 < REF_DEPTH) stack.push({ dir: join(cur.dir, e.name), prefix: rel, depth: cur.depth + 1 });
        } else if (st.isFile() && safeBranch(rel)) {
          if (out.size >= L.refs) {
            state.refs = true;
            return;
          }
          out.add(rel);
        }
      }
    } catch {
      /* keep what was read */
    } finally {
      try {
        d.closeSync();
      } catch {
        /* ignore */
      }
    }
  }
}

function packedRefs(common: string, local: Set<string>, remote: Set<string>, state: { refs: boolean }, budget: ByteBudget, L: GitLimits): void {
  const text = guardedRead(join(common, "packed-refs"), L.packedRefsBytes, budget, L.totalBytes);
  if (text === undefined) return;
  for (const line of text.split("\n")) {
    if (line.length > 300 || line === "" || line.startsWith("#") || line.startsWith("^")) continue;
    const m = /^[0-9a-f]{40,64} (refs\/(?:heads|remotes)\/.+)$/.exec(line.replace(/\r$/, ""));
    if (!m?.[1]) continue;
    const isHeads = m[1].startsWith("refs/heads/");
    const name = m[1].slice(isHeads ? 11 : 13);
    if (!safeBranch(name)) continue;
    const set = isHeads ? local : remote;
    if (set.size >= L.refs && !set.has(name)) state.refs = true;
    else set.add(name);
  }
}

/** Branches of the repository at `root`. `truncated` is set when a limit cut the lists. */
export function readBranches(root: string, L: GitLimits, budget: ByteBudget = newBudget()): Branches & { truncated: boolean } {
  const none = { git: false, current: null, detached: false, default: null, local: [], remote: [], truncated: false };
  const g = resolveGit(root, budget, L);
  if (!g) return none;
  const state = { visits: 0, refs: false };
  const local = new Set<string>();
  const remote = new Set<string>();
  // Every component is checked: a symlinked refs/ folder is not entered.
  if (realDir(join(g.common, "refs"))) {
    walkRefs(join(g.common, "refs", "heads"), local, state, L);
    walkRefs(join(g.common, "refs", "remotes"), remote, state, L);
  }
  packedRefs(g.common, local, remote, state, budget, L);
  for (const r of [...remote]) if (r.endsWith("/HEAD") || r === "HEAD") remote.delete(r);

  let current: string | null = null;
  let detached = false;
  const head = oneLine(guardedRead(join(g.gitDir, "HEAD"), SMALL, budget, L.totalBytes))?.trim();
  if (head !== undefined) {
    const sym = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    if (sym?.[1]) current = safeBranch(sym[1]) ? sym[1] : null;
    else if (/^[0-9a-f]{40,64}$/.test(head)) detached = true;
  }

  let def: string | null = null;
  const originDir = join(g.common, "refs", "remotes", "origin");
  const originHead = realDir(join(g.common, "refs")) && realDir(join(g.common, "refs", "remotes")) && realDir(originDir)
    ? oneLine(guardedRead(join(originDir, "HEAD"), SMALL, budget, L.totalBytes))?.trim()
    : undefined;
  const om = originHead === undefined ? null : /^ref:\s*refs\/remotes\/origin\/(.+)$/.exec(originHead);
  if (om?.[1] && safeBranch(om[1])) def = om[1];
  else if (local.has("main")) def = "main";
  else if (local.has("master")) def = "master";

  return {
    git: true,
    current,
    detached,
    default: def,
    local: [...local].sort(cmp),
    remote: [...remote].sort(cmp),
    truncated: state.refs,
  };
}
