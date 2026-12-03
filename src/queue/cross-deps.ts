/**
 * "Depends on" issues in other repositories ("owner/name#12"): which of them still hold a story. Only a GitHub repository the
 * watcher's account added to the Foundry counts. Its issue is read the repository's own way first (its sign-in, or the server's
 * own access for an admin's `none` repository). Under the same GitHub owner, the sign-in of the watcher's repository is next.
 * A non-admin's `none` repository is never read. A failure keeps the story held, unless the issue is known to be closed
 * (from the last successful read, or what the caller has stored): then it counts as done. Nothing is read for that.
 */
import { findOwnedRepo, type RepoRecord } from "../auth/repos.js";
import { getUser } from "../auth/users.js";
import { errorLine } from "../errors.js";
import { restIssue, withGhEnv, type RestIssue } from "../github.js";
import { crossDependencies, crossState, type CrossState, type DoneRule } from "./deps.js";
import type { RepoGhIdentity } from "./gh-identity.js";

/** Issues of other repositories read at most per check; the others hold their story until a later check. */
export const CROSS_READS_PER_CHECK = 20;
/** Time limit of one read. */
export const CROSS_READ_MS = 20_000;

export const NO_OWN_SIGN_IN = "the repository has no sign-in of its own";
export const NOT_ALLOWED = `${NO_OWN_SIGN_IN}; tried: nothing, because the server's own access is only for an admin`;

/** Error texts that mean "this sign-in cannot read the issue" (not a passing problem). */
const CANNOT_READ = /HTTP 40[134]\b|not found|forbidden|not accessible|bad credentials/i;

/** An issue of another repository that holds a story. */
export interface CrossBlocker {
  repo: string;
  issue: number;
  /** It was closed as not planned: only the owner can sort that out. */
  notPlanned?: true;
  /** (method none) No allowed way could read the issue: only the owner can sort that out. */
  noSignIn?: true;
}

/** A dependency of another repository that could not be read in this check but is known to be closed (not as not planned). */
export interface UnreadDone { repo: string; issue: number; source: "last-read" | "issue-list"; at: string }

/** The status-comment line for them. */
export function unreadNote(list: readonly UnreadDone[]): string {
  return list.map((u) => `${u.repo}#${u.issue} could not be read, so it counts as done: it was closed when the Foundry last saw it (${u.at.slice(0, 10)}).`).join(" ");
}

export interface CrossDepOptions {
  /** The watcher's repository ("owner/name"): a reference to it is not a cross reference. */
  selfRepo: string;
  /** The watcher's account; without one no repository counts. */
  owner: string | undefined;
  rule: () => DoneRule;
  /** The sign-in of a stored repository (kept by the caller). */
  identity: (repoId: string) => RepoGhIdentity | undefined;
  /** The sign-in of the watcher's own repository (kept by the caller). */
  selfIdentity?: () => RepoGhIdentity | undefined;
  /** Is this account an admin? The default reads the accounts of the Foundry. */
  isAdmin?: (userId: string) => boolean;
  /** A line for Recent activity. */
  act: (msg: string) => void;
  /** A warning line for the log. */
  warn: (msg: string) => void;
  find?: (owner: string, name: string) => RepoRecord | undefined;
  read?: (repo: string, issue: number, timeoutMs: number) => Promise<RestIssue | undefined>;
  cap?: number;
  /** What is known of an issue without reading it (the caller's stored issue list); undefined: nothing known. */
  knownState?: (repo: string, issue: number) => { closed: boolean; at: string } | undefined;
}

/** A way to read an issue: the other repository's own way, or the sign-in of the watcher's repository. */
type Way = "own" | "story";
type Try = { way: Way; why: string; cannotRead: boolean };
type Readable = { kind: "ok"; rec: RepoRecord; ways: Way[] };
type Lookup = { kind: "skip" } | { kind: "refused"; why: string; noSignIn?: true } | Readable;
type Result = { state: CrossState; closed?: true } | { failed: string; noSignIn?: true; skipped?: true };
type CrossRef = { repo: string; issue: number };

const keyOf = (repo: string, issue: number) => `${repo.toLowerCase()}#${issue}`;
/** The GitHub account or organisation of "owner/name". */
const githubOwner = (repo: string) => repo.split("/")[0]!.toLowerCase();

/** One per watcher. `startCheck(bodies)` at the start of every check. */
export class CrossDeps {
  private lookups = new Map<string, Lookup>();
  private results = new Map<string, Promise<Result>>();
  private said = new Set<string>();
  /**
   * Refusals already written to the log, kept across checks: "story|reference" → the reason and the check that last saw it.
   * An entry goes when the reference resolves another way, or when the last whole check did not look at it.
   */
  private refusals = new Map<string, { why: string; seen: number }>();
  private capSaid = false;
  /** What the last successful read of each reference said, kept across checks. */
  private lastRead = new Map<string, { closed: boolean; at: string }>();
  /** Per story: the references of this check that count as done although they could not be read. */
  private unread = new Map<number, UnreadDone[]>();
  /** The number of the check that runs (1 for the first). */
  private serial = 0;
  /** The check in which each reference last got a read slot (absent: never). */
  private lastSlot = new Map<string, number>();
  /** The references that are read in this check. */
  private slots = new Set<string>();
  private readonly find: (owner: string, name: string) => RepoRecord | undefined;
  private readonly read: (repo: string, issue: number, timeoutMs: number) => Promise<RestIssue | undefined>;
  private readonly cap: number;
  private readonly isAdmin: (userId: string) => boolean;

  constructor(private o: CrossDepOptions) {
    this.find = o.find ?? findOwnedRepo;
    this.read = o.read ?? restIssue;
    this.cap = o.cap ?? CROSS_READS_PER_CHECK;
    this.isAdmin = o.isAdmin ?? ((id) => getUser(id)?.role === "admin");
  }

  /**
   * Starts a check. `bodies` are the issues this check looks at: their references get the read slots (at most `cap`),
   * the ones read longest ago first, so that no reference is starved by the others. Kept from earlier checks: which refusals
   * the log has told already, and the last successful read, which only counts when a reference cannot be read (so a reopened
   * issue that can be read holds again). A reference without a slot is not read, so it holds its story.
   */
  startCheck(bodies: readonly { number: number; body?: string }[] = []): void {
    this.lookups.clear();
    this.results.clear();
    this.said.clear();
    this.unread.clear();
    // Forget a refusal only when no look at it happened in the whole last check: a story found late in a check still counts.
    for (const [k, e] of this.refusals) if (e.seen < this.serial) this.refusals.delete(k);
    this.capSaid = false;
    this.serial++;
    this.slots = this.plan(bodies);
  }

  private plan(bodies: readonly { body?: string }[]): Set<string> {
    const self = this.o.selfRepo.toLowerCase();
    const refs = new Map<string, CrossRef>();
    for (const b of bodies) {
      for (const r of crossDependencies(b.body ?? "")) {
        if (r.repo.toLowerCase() === self) continue;
        const k = keyOf(r.repo, r.issue);
        if (!refs.has(k)) refs.set(k, r);
      }
    }
    for (const k of [...this.lastRead.keys()]) if (!refs.has(k)) this.lastRead.delete(k);
    const waiting = [...refs.entries()].filter(([, r]) => this.lookup(r.repo).kind === "ok").map(([k]) => k);
    waiting.sort((a, b) => (this.lastSlot.get(a) ?? 0) - (this.lastSlot.get(b) ?? 0) || (a < b ? -1 : a > b ? 1 : 0));
    const slots = new Set(waiting.slice(0, this.cap));
    for (const k of slots) this.lastSlot.set(k, this.serial);
    return slots;
  }

  /**
   * The cross references of an issue that still hold it, sorted. `alive` throws when the check must stop (the watcher was
   * stopped, the check given up): it runs after a sign-in is prepared and after a read, and its error is passed on as it is.
   */
  async blockers(issue: { number: number; body?: string }, markedOnly: boolean, alive: () => void = () => {}): Promise<CrossBlocker[]> {
    const refs = crossDependencies(issue.body ?? "", { markedOnly });
    const self = this.o.selfRepo.toLowerCase();
    const out: CrossBlocker[] = [];
    const done: UnreadDone[] = [];
    /** A reference that could not be read: true when it is known to be closed, so it holds nothing. */
    const countsAsDone = (ref: CrossRef): boolean => {
      const known = this.known(ref.repo, ref.issue);
      if (!known) return false;
      done.push(known);
      this.once("act", `#${issue.number}: ${ref.repo}#${ref.issue} could not be read; counted as done, it was closed when last seen (${known.at.slice(0, 10)})`);
      return true;
    };
    for (const ref of refs) {
      if (ref.repo.toLowerCase() === self) continue;
      const name = `${ref.repo}#${ref.issue}`;
      const look = this.lookup(ref.repo);
      const rk = `${issue.number}|${keyOf(ref.repo, ref.issue)}`;
      if (look.kind === "skip") {
        this.refusals.delete(rk);
        this.once("act", `#${issue.number}: ${name} is not a repository of the Foundry; not waited for`);
        continue;
      }
      if (look.kind === "refused") {
        this.refuse(rk, `#${issue.number}: ${name}`, look.why);
        if (countsAsDone(ref)) continue;
        out.push({ repo: ref.repo, issue: ref.issue, ...(look.noSignIn ? { noSignIn: true as const } : {}) });
        continue;
      }
      const r = await this.result(look, ref.repo, ref.issue, alive);
      alive(); // also for a result another call read: a stopped check goes no further
      if ("failed" in r && r.noSignIn) {
        this.refuse(rk, `#${issue.number}: ${name}`, r.failed);
        if (countsAsDone(ref)) continue;
        out.push({ repo: ref.repo, issue: ref.issue, noSignIn: true });
        continue;
      }
      this.refusals.delete(rk);
      if ("failed" in r) {
        this.once("warn", `#${issue.number}: ${name} could not be read: ${r.failed}`);
        if (!r.skipped && countsAsDone(ref)) continue;
        out.push({ repo: ref.repo, issue: ref.issue });
      } else if (r.state === "not_planned") out.push({ repo: ref.repo, issue: ref.issue, notPlanned: true });
      else if (r.state === "open") out.push({ repo: ref.repo, issue: ref.issue });
    }
    if (done.length) this.unread.set(issue.number, done);
    else this.unread.delete(issue.number);
    return out;
  }

  /** The dependencies of this story counted as done in this check because they are known to be closed. */
  unreadDone(issue: { number: number }): UnreadDone[] {
    return this.unread.get(issue.number) ?? [];
  }

  /** The newer of the last read and the stored state, when that one says closed. */
  private known(repo: string, issue: number): UnreadDone | undefined {
    const read = this.lastRead.get(keyOf(repo, issue));
    const stored = this.o.knownState?.(repo, issue);
    const newer = !!stored && (!read || Date.parse(stored.at) > Date.parse(read.at));
    const state = newer ? stored : read;
    return state?.closed ? { repo, issue, source: newer ? "issue-list" : "last-read", at: state.at } : undefined;
  }

  /** Something only the owner can sort out: told once per story and reason, also across checks. */
  private refuse(key: string, what: string, why: string) {
    const was = this.refusals.get(key);
    this.refusals.set(key, { why, seen: this.serial });
    if (was?.why !== why) this.o.warn(`${what} could not be read: ${why}`);
  }

  /**
   * The cross references of an issue that count as done because their issue is closed as completed. Only what `blockers()`
   * read in this check: nothing is asked of GitHub here.
   */
  async completed(issue: { body?: string }, markedOnly: boolean): Promise<CrossRef[]> {
    const out: CrossRef[] = [];
    for (const ref of crossDependencies(issue.body ?? "", { markedOnly })) {
      const r = await this.results.get(keyOf(ref.repo, ref.issue))?.catch(() => undefined);
      if (r && "state" in r && r.state === "done" && r.closed) out.push(ref);
    }
    return out;
  }

  private once(kind: "act" | "warn", msg: string) {
    if (this.said.has(msg)) return;
    this.said.add(msg);
    this.o[kind](msg);
  }

  private lookup(repo: string): Lookup {
    const k = repo.toLowerCase();
    let l = this.lookups.get(k);
    if (l) return l;
    if (!this.o.owner) l = { kind: "skip" };
    else {
      try {
        const rec = this.find(this.o.owner, repo);
        if (!rec || rec.owner !== this.o.owner) l = { kind: "skip" };
        // Before any way is chosen: a non-admin's `none` repository is not read at all, also not with the watcher's sign-in.
        else if (rec.method === "none" && !this.isAdmin(rec.owner)) l = { kind: "refused", why: NOT_ALLOWED, noSignIn: true };
        else {
          const story = githubOwner(repo) === githubOwner(this.o.selfRepo) && this.o.selfIdentity?.() !== undefined;
          l = { kind: "ok", rec, ways: story ? ["own", "story"] : ["own"] };
        }
      } catch (e) {
        l = { kind: "refused", why: errorLine((e as Error).message) };
      }
    }
    this.lookups.set(k, l);
    return l;
  }

  /** Each issue is read once per check, and only when it has a slot in this check. A rejection is the `alive()` error. */
  private result(look: Readable, repo: string, issue: number, alive: () => void): Promise<Result> {
    const k = keyOf(repo, issue);
    let p = this.results.get(k);
    if (p) return p;
    if (!this.slots.has(k)) {
      if (!this.capSaid) {
        this.capSaid = true;
        this.o.warn(`issues of other repositories: at most ${this.cap} are read per check; the others wait for the next check`);
      }
      // Not read, so it may have reopened: it holds, even when it was closed at an earlier read (#967).
      p = Promise.resolve({ failed: `not read in this check: at most ${this.cap} issues of other repositories are read per check`, skipped: true as const });
    } else {
      p = this.readOne(look, repo, issue, alive);
    }
    this.results.set(k, p);
    return p;
  }

  /** Tries the allowed ways in order; the first readable issue is the answer, whatever its state. */
  private async readOne({ rec, ways }: Readable, repo: string, issue: number, alive: () => void): Promise<Result> {
    const tries: Try[] = [];
    /** The sessions already read with: the same one is not asked twice. */
    const stamps = new Set<string>();
    for (const way of ways) {
      const failed = (why: string, cannotRead = CANNOT_READ.test(why)) => { tries.push({ way, why, cannotRead }); };
      const id = way === "own" ? this.o.identity(rec.id) : this.o.selfIdentity?.();
      if (!id) {
        failed("its sign-in is not available here", true);
        continue;
      }
      let session;
      try {
        session = await id.prepare();
      } catch (e) {
        alive();
        failed(errorLine((e as Error).message), true);
        continue;
      }
      alive(); // a stopped watcher does not start the read
      if (stamps.has(session.stamp)) continue;
      stamps.add(session.stamp);
      let got: RestIssue | undefined;
      try {
        got = await withGhEnv(session, () => this.read(repo, issue, CROSS_READ_MS));
      } catch (e) {
        alive(); // a stopped watcher's check ends here, without a read failure
        failed(errorLine((e as Error).message));
        continue;
      }
      alive();
      if (typeof got?.state === "string") {
        const state = crossState(got, this.o.rule());
        const closed = got.state.toLowerCase() === "closed";
        this.lastRead.set(keyOf(repo, issue), { closed: closed && state === "done", at: new Date().toISOString() });
        return { state, ...(closed ? { closed: true as const } : {}) };
      }
      failed("GitHub does not know it", true);
    }
    const why = this.failedLine(rec, tries);
    return rec.method === "none" && tries.every((t) => t.cannotRead) ? { failed: why, noSignIn: true } : { failed: why };
  }

  /** Why no way worked. A repository with a sign-in of its own and only one try keeps that try's text. */
  private failedLine(rec: RepoRecord, tries: Try[]): string {
    const none = rec.method === "none";
    if (!none && tries.length === 1) return tries[0]!.why;
    const label = (way: Way) => (way === "story" ? `the sign-in of ${this.o.selfRepo}` : none ? "the server's own access" : "its own sign-in");
    const start = none ? `${NO_OWN_SIGN_IN} that works` : "no sign-in could read it";
    return `${start}; tried: ${tries.map((t) => `${label(t.way)}: ${t.why}`).join("; ")}`;
  }
}
