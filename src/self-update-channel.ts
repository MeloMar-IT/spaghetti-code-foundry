import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { githubKey } from "./auth/repo-url.js";
import type { SelfUpdateConfig } from "./config.js";
import { redactText } from "./credentials/redact.js";
import { cleanLine } from "./errors.js";
import { gh } from "./github.js";
import { readFindings, type Finding } from "./monitor/findings.js";
import type { UpdateState } from "./self-update-state.js";

/**
 * Update channels. An `early` install follows main and publishes a signed note on how each commit ran; a `stable` install only takes
 * a commit with a verified "good" note and no "bad" note. Here: the pure rules, the record of the early install
 * (`self-update-channel.json`, written only by the server), which channel an install takes, and the `gh` calls.
 */

export type Channel = "early" | "stable";
export type Verdict = "good" | "bad";

/** How long a commit has to run (not wall-clock time) before it counts as good. */
export const RUN_WELL_MS = 24 * 3_600_000;
export const COUNT_EVERY_MS = 60_000;
/** A longer gap between two looks (server down, machine asleep) does not count. */
export const MAX_GAP_MS = 120_000;
export const MONITOR_FRESH_MS = 30 * 60_000;
export const SLO_FOUNDRY_DETECTORS = ["policy-service-failure", "evidence-finalization", "step-latency-p95"];
export const NOTES_TAG = "update-notes";
export const NOTE_WORKFLOW = "release-note.yml";
const DETECT_RETRY_MS = 3_600_000;
const SEND_WAIT_MS = 30 * 60_000;
const MAX_SEND_WAIT_MS = 6 * 3_600_000;
const SET_ASIDE_MS = 3_600_000;
const VERIFIES_PER_CHECK = 3;
const API_TIMEOUT_MS = 30_000;
const VERIFY_TIMEOUT_MS = 2 * 60_000;
const MAX_DONE = 100;

export const channelFileFor = (updateFile: string): string => join(dirname(updateFile), "self-update-channel.json");

export const noteName = (commit: string, v: Verdict): string => `note-${commit}-${v}.json`;
export function parseNoteName(name: string): { commit: string; verdict: Verdict } | undefined {
  const m = /^note-([0-9a-f]{40})-(good|bad)\.json$/.exec(name);
  return m ? { commit: m[1]!, verdict: m[2] as Verdict } : undefined;
}

export const isMarkedBad = (names: readonly string[], commit: string): boolean => names.includes(noteName(commit, "bad"));

/** The commits of `ahead` (newest first) with a good note and no bad note. A bad note always wins. */
export function candidates(ahead: readonly string[], names: readonly string[]): string[] {
  const have = new Set(names);
  return ahead.filter((c) => have.has(noteName(c, "good")) && !have.has(noteName(c, "bad")));
}

const oneLine = (e: unknown): string => {
  try {
    return cleanLine(redactText(String((e as Error)?.message ?? e))).slice(0, 200);
  } catch {
    return "the output is not shown";
  }
};

// ---- the record ----

const Sha = z.string().regex(/^[0-9a-f]{40}$/);
const VerdictSchema = z.enum(["good", "bad"]);
const RecordSchema = z.object({
  /** The commit that is being judged. `blind`: the findings could not be read at some time, so it can never end good. */
  trial: z.object({ commit: Sha, since: z.string(), ranMs: z.number().min(0), blind: z.boolean().optional() }).optional(),
  /** Verdicts whose note is not seen on the release yet. */
  pending: z.array(z.object({ commit: Sha, verdict: VerdictSchema, why: z.enum(["ran_well", "slo", "rollback"]), tries: z.number().int().min(0), nextAt: z.string().optional() })).default([]),
  /** Seen on the release. */
  done: z.array(z.object({ commit: Sha, verdict: VerdictSchema })).default([]),
});
export type ChannelRecord = z.infer<typeof RecordSchema>;
type Pending = ChannelRecord["pending"][number];

/** A missing or broken file reads as empty. */
export function loadChannelRecord(file: string): ChannelRecord {
  try {
    return RecordSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return { pending: [], done: [] };
  }
}

export function saveChannelRecord(record: ChannelRecord, file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n");
  renameSync(tmp, file);
}

const has = (list: { commit: string; verdict: Verdict }[], commit: string, verdict?: Verdict) => list.some((x) => x.commit === commit && (!verdict || x.verdict === verdict));

function addVerdict(r: ChannelRecord, commit: string, verdict: Verdict, why: Pending["why"]): ChannelRecord {
  if (has(r.pending, commit, verdict) || has(r.done, commit, verdict)) return r;
  if (verdict === "good" && (has(r.pending, commit, "bad") || has(r.done, commit, "bad"))) return r;
  const pending = verdict === "bad" ? r.pending.filter((p) => !(p.commit === commit && p.verdict === "good")) : r.pending;
  return { ...r, pending: [...pending, { commit, verdict, why, tries: 0 }] };
}

export interface Observation {
  /** The commit this process runs. */
  commit: string;
  state: UpdateState;
  findings: { findings: Finding[]; broken: boolean };
  /** A `.broken` copy of the findings is newer than the start of the trial. */
  brokenSince: boolean;
  monitorOkAt?: Date;
  /** Running time since the last look. */
  elapsedMs: number;
  now: number;
  /** Only an early install judges its running commit: on any other channel no trial runs and no time counts. */
  early: boolean;
  /** When a new trial of the running commit starts (its findings count from then). */
  startedAt: number;
}

export const monitorFresh = (okAt: Date | undefined, now: number): boolean => !!okAt && now - okAt.getTime() <= MONITOR_FRESH_MS;

/** Pure: what one look at the running version adds to the record. */
export function observe(record: ChannelRecord, o: Observation): ChannelRecord {
  let r = record;
  const f = o.state.failed;
  if (f && (f.stage === "apply" || f.stage === "start")) r = addVerdict(r, f.commit, "bad", "rollback");
  // only an early install judges its running commit: on another channel (or while the channel is not known) no trial runs
  if (!o.early) return r.trial ? { ...r, trial: undefined } : r;
  if (r.trial && (r.trial.commit !== o.commit || has(r.pending, o.commit, "bad"))) r = { ...r, trial: undefined };
  // any running commit gets a trial, also one that was never installed by an update (a fresh or manual install)
  if (!r.trial && !has(r.pending, o.commit) && !has(r.done, o.commit)) {
    r = { ...r, trial: { commit: o.commit, since: new Date(o.startedAt).toISOString(), ranMs: 0 } };
  }
  let trial = r.trial;
  if (!trial) return r;
  const since = Date.parse(trial.since);
  const slow = o.findings.findings.some((x) => x.about === "foundry" && SLO_FOUNDRY_DETECTORS.includes(x.detector) && Date.parse(x.firstSeen) >= since);
  if (slow) return addVerdict({ ...r, trial: undefined }, trial.commit, "bad", "slo");
  if (o.findings.broken || o.brokenSince) trial = { ...trial, blind: true };
  if (o.elapsedMs > 0 && o.elapsedMs <= MAX_GAP_MS && !o.findings.broken && monitorFresh(o.monitorOkAt, o.now)) {
    trial = { ...trial, ranMs: trial.ranMs + o.elapsedMs };
  }
  // a blind trial never ends good; it stays open, so that no new trial starts and a later finding still marks the commit bad
  if (trial.ranMs < RUN_WELL_MS || trial.blind) return { ...r, trial };
  return addVerdict({ ...r, trial: undefined }, trial.commit, "good", "ran_well");
}

/** Reads what `observe()` needs from disk, and saves the record when it changed. Synchronous: no other write can come between. */
export function observeFiles(o: { file: string; findingsFile: string; commit: string; state: UpdateState; monitorOkAt?: Date; elapsedMs: number; now: number; early: boolean }): ChannelRecord {
  const record = loadChannelRecord(o.file);
  const updated = o.state.updated?.to === o.commit ? Date.parse(o.state.updated.at) : Number.NaN;
  // a new trial starts when the commit was installed by an update, or now (a fresh install)
  const startedAt = Number.isNaN(updated) || updated > o.now ? o.now : updated;
  const since = record.trial?.commit === o.commit ? Date.parse(record.trial.since) : startedAt;
  let brokenSince = false;
  try {
    const s = statSync(`${o.findingsFile}.broken`);
    brokenSince = Math.max(s.mtimeMs, s.ctimeMs) > since;
  } catch {
    // no broken copy
  }
  const next = observe(record, { ...o, startedAt, findings: readFindings(o.findingsFile), brokenSince });
  if (JSON.stringify(next) !== JSON.stringify(record)) saveChannelRecord(next, o.file);
  return next;
}

// ---- sending the verdicts ----

/** Sends the pending verdicts that are due, until each is seen on the release. Never throws. */
export async function publishVerdicts(o: { file: string; repo: string; gh: ChannelGh; now: () => number; go: () => boolean; say: (m: string) => void }): Promise<void> {
  try {
    if (!loadChannelRecord(o.file).pending.length) return;
    const names = await o.gh.noteNames(o.repo);
    // load, change and save without an await in between: `observe` writes the same file
    const change = (edit: (r: ChannelRecord) => ChannelRecord) => saveChannelRecord(edit(loadChannelRecord(o.file)), o.file);
    change((r) => {
      const seen = r.pending.filter((p) => names.includes(noteName(p.commit, p.verdict)));
      const pending = r.pending.filter((p) => !seen.includes(p) && !(p.verdict === "good" && isMarkedBad(names, p.commit)));
      const done = [...r.done, ...seen.map(({ commit, verdict }) => ({ commit, verdict }))].slice(-MAX_DONE);
      return { ...r, pending, done };
    });
    const due = loadChannelRecord(o.file).pending.filter((p) => {
      const left = Date.parse(p.nextAt ?? "") - o.now();
      return !(left > 0 && left <= MAX_SEND_WAIT_MS);
    });
    for (const p of due) {
      if (!o.go()) return;
      // a bad verdict that came while another one was sent removes the good one
      if (!has(loadChannelRecord(o.file).pending, p.commit, p.verdict)) continue;
      const wait = Math.min(SEND_WAIT_MS * 2 ** p.tries, MAX_SEND_WAIT_MS);
      let failed: string | undefined;
      try {
        await o.gh.dispatch(o.repo, p.commit, p.verdict);
      } catch (e) {
        failed = oneLine(e);
      }
      change((r) => ({
        ...r,
        pending: r.pending.map((x) => (x.commit === p.commit && x.verdict === p.verdict ? { ...x, tries: x.tries + 1, nextAt: new Date(o.now() + wait).toISOString() } : x)),
      }));
      o.say(failed
        ? `self-update: the ${p.verdict} note for ${p.commit.slice(0, 7)} could not be sent (${failed}); it is tried again`
        : `self-update: asked for the ${p.verdict} note of ${p.commit.slice(0, 7)}`);
    }
  } catch (e) {
    o.say(`self-update: the update notes could not be published (${oneLine(e)})`);
  }
}

// ---- which channel ----

export class ChannelResolver {
  private found?: { repo: string; channel: Channel; why: string };
  private failed?: { repo: string; at: number };

  constructor(private gh: ChannelGh, private now: () => number = Date.now) {}

  /** The channel as far as it is known, without asking. */
  known(cfg: SelfUpdateConfig): Channel | undefined {
    return cfg.channel ?? (this.found && this.found.repo === cfg.repo ? this.found.channel : undefined);
  }

  /** The set channel wins. Else: `early` only when the GitHub login can push to the repository. Never throws. */
  async resolve(cfg: SelfUpdateConfig): Promise<{ channel: Channel; why: string }> {
    if (cfg.channel) return { channel: cfg.channel, why: "set in the config" };
    const repo = cfg.repo ?? "";
    if (this.found?.repo === repo) return this.found;
    const unknown = { channel: "stable" as const, why: "whether the GitHub login can push could not be checked" };
    if (this.failed?.repo === repo && this.now() - this.failed.at < DETECT_RETRY_MS) return unknown;
    try {
      const push = await this.gh.canPush(repo);
      this.found = push
        ? { repo, channel: "early", why: `the GitHub login can push to ${repo}` }
        : { repo, channel: "stable", why: `the GitHub login cannot push to ${repo}` };
      return this.found;
    } catch {
      this.failed = { repo, at: this.now() };
      return unknown;
    }
  }
}

// ---- verifying, for `stable` ----

export type Verified = { ok: true } | { ok: false; why: string; timedOut?: boolean };

export class NoteChecker {
  private verified = new Set<string>();
  private aside = new Map<string, number>();

  constructor(private gh: ChannelGh, private now: () => number = Date.now, private say: (m: string) => void = () => {}) {}

  /** One full verification now. A failure is set aside for an hour. */
  async verify(repo: string, commit: string): Promise<Verified> {
    const key = `${repo}|${commit}`;
    let res: Verified;
    try {
      res = await this.gh.verifyGood(repo, commit);
    } catch (e) {
      res = { ok: false, why: oneLine(e) };
    }
    if (res.ok) {
      this.verified.add(key);
      this.aside.delete(key);
    } else {
      this.verified.delete(key);
      this.aside.set(key, this.now() + SET_ASIDE_MS);
      this.say(`self-update: the good note of ${commit.slice(0, 7)} could not be verified (${res.why})`);
    }
    return res;
  }

  /** The first commit of `list` that is verified. At most 3 new verifications per call; those set aside are skipped. */
  async first(repo: string, list: readonly string[]): Promise<string | undefined> {
    let tries = 0;
    for (const c of list) {
      const key = `${repo}|${c}`;
      if (this.verified.has(key)) return c;
      if (tries >= VERIFIES_PER_CHECK || (this.aside.get(key) ?? 0) > this.now()) continue;
      tries++;
      const res = await this.verify(repo, c);
      if (res.ok) return c;
      if (res.timedOut) tries = VERIFIES_PER_CHECK; // GitHub does not answer: no more calls in this round
    }
    return undefined;
  }
}

// ---- gh ----

export interface ChannelGh {
  canPush(repo: string): Promise<boolean>;
  /** The names of the assets of the notes release; no release: none. */
  noteNames(repo: string): Promise<string[]>;
  verifyGood(repo: string, commit: string): Promise<Verified>;
  dispatch(repo: string, commit: string, verdict: Verdict): Promise<void>;
  resolveCommit(repo: string, ref: string): Promise<string>;
  /** Whether GitHub ran the tests of this exact code (this commit, or a pull request head with the same tree) and every check passed. Reading only. */
  checksPassed(repo: string, commit: string): Promise<ChecksVerdict>;
}

export type ChecksVerdict = { ok: true; by: string } | { ok: false; why: string };
export interface CheckRun { name: string; status: string; conclusion: string | null }
const CheckRunsSchema = z.array(z.object({ name: z.string(), status: z.string(), conclusion: z.string().nullable() }));
const SHA_RE = /^[0-9a-f]{40}$/;

/**
 * Pure: whether these check runs prove that the tests passed. At least one check must be about tests (its name says "test"), every
 * check must be finished, and every one must have succeeded, been skipped or been neutral. Else why not.
 */
export function judgeChecks(runs: readonly CheckRun[]): ChecksVerdict {
  if (!runs.length) return { ok: false, why: "GitHub has no checks for this code" };
  if (!runs.some((r) => /test/i.test(r.name))) return { ok: false, why: "none of the checks on GitHub is about tests" };
  const open = runs.filter((r) => r.status !== "completed");
  if (open.length) return { ok: false, why: "a check on GitHub has not finished" };
  const bad = runs.find((r) => !["success", "skipped", "neutral"].includes(r.conclusion ?? ""));
  if (bad) return { ok: false, why: "a check on GitHub did not pass" };
  return { ok: true, by: `${runs.length} checks` };
}

export type GhRun = (args: string[], timeoutMs: number) => Promise<string>;

export function ghChannel(run: GhRun = (args, t) => gh(args, undefined, t), tmpDir: string = tmpdir()): ChannelGh {
  return {
    async canPush(repo) {
      return (await run(["api", `repos/${repo}`, "--jq", ".permissions.push"], API_TIMEOUT_MS)).trim() === "true";
    },
    async noteNames(repo) {
      let out: string;
      try {
        out = await run(["api", `repos/${repo}/releases/tags/${NOTES_TAG}`, "--jq", "[.assets[].name]"], API_TIMEOUT_MS);
      } catch (e) {
        const err = e as { message?: string; stderr?: string };
        if (/HTTP 404/.test(`${err.stderr ?? ""} ${err.message ?? ""}`)) return [];
        throw e;
      }
      return z.array(z.string()).parse(JSON.parse(out));
    },
    async verifyGood(repo, commit) {
      let dir: string | undefined;
      try {
        dir = mkdtempSync(join(tmpDir, "scf-note-"));
        const name = noteName(commit, "good");
        const file = join(dir, name);
        await run(["release", "download", NOTES_TAG, "--repo", repo, "--pattern", name, "--dir", dir], VERIFY_TIMEOUT_MS);
        await run(["attestation", "verify", file, "--repo", repo, "--signer-workflow", `${repo}/.github/workflows/${NOTE_WORKFLOW}`], VERIFY_TIMEOUT_MS);
        const note = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; repo?: unknown; commit?: unknown; verdict?: unknown } | null;
        const matches = note?.version === 1 && typeof note.repo === "string" && githubKey(note.repo) === githubKey(repo) && note.commit === commit && note.verdict === "good";
        return matches ? { ok: true } : { ok: false, why: "the note does not name this repository, commit and verdict" };
      } catch (e) {
        return { ok: false, why: oneLine(e), ...((e as { killed?: boolean }).killed ? { timedOut: true } : {}) };
      } finally {
        if (dir) rmSync(dir, { recursive: true, force: true });
      }
    },
    async dispatch(repo, commit, verdict) {
      await run(["workflow", "run", NOTE_WORKFLOW, "--repo", repo, "--ref", "main", "-f", `commit=${commit}`, "-f", `verdict=${verdict}`], API_TIMEOUT_MS);
    },
    async checksPassed(repo, commit) {
      try {
        if (!SHA_RE.test(commit)) return { ok: false, why: "the commit is not known" };
        const treeOf = async (sha: string): Promise<string> => (await run(["api", `repos/${repo}/commits/${sha}`, "--jq", ".commit.tree.sha"], API_TIMEOUT_MS)).trim();
        const tree = await treeOf(commit);
        if (!SHA_RE.test(tree)) return { ok: false, why: "the tree of the commit is not known" };
        // the commit itself, then the heads of the pull requests that brought it in (a merge made on GitHub is tested on the pull request)
        const heads = z.array(z.string().regex(SHA_RE)).parse(JSON.parse(await run(["api", `repos/${repo}/commits/${commit}/pulls`, "--jq", "[.[].head.sha]"], API_TIMEOUT_MS)));
        let why = "GitHub has no checks for this code";
        for (const sha of [commit, ...heads.filter((h) => h !== commit).slice(0, 5)]) {
          if (sha !== commit && (await treeOf(sha)) !== tree) {
            why = "the pull request head is not the same code";
            continue;
          }
          const out = await run(["api", `repos/${repo}/commits/${sha}/check-runs?per_page=100`, "--jq", "[.check_runs[] | {name, status, conclusion}]"], API_TIMEOUT_MS);
          const v = judgeChecks(CheckRunsSchema.parse(JSON.parse(out)));
          if (v.ok) return { ok: true, by: `${v.by} on ${sha === commit ? "this commit" : `pull request head ${sha.slice(0, 7)}`}` };
          why = v.why;
        }
        return { ok: false, why };
      } catch (e) {
        return { ok: false, why: `GitHub could not be asked: ${oneLine(e)}` };
      }
    },
    async resolveCommit(repo, ref) {
      const sha = (await run(["api", `repos/${repo}/commits/${ref}`, "--jq", ".sha"], API_TIMEOUT_MS)).trim();
      // a branch or tag with a name of hex digits must not stand in for a commit
      if (!/^[0-9a-f]{40}$/.test(sha) || !sha.startsWith(ref.toLowerCase())) throw new Error(`${ref} is not a commit of ${repo}`);
      return sha;
    },
  };
}
