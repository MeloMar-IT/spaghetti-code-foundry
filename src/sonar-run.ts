import { execFile, execFileSync, spawn, type ChildProcess, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { request as httpRequest } from "node:http";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { makeRedactor, redactStream } from "./credentials/redact.js";
import { checkSonar } from "./sonar-check.js";
import { candidateRules, instructionsAt, INSTRUCTIONS_MAX, parseRulesSection, returningFindings, RULES_FILE, type GitRead, type InstructionsFile } from "./sonar-learn.js";
import { parseFindingsFile } from "./sonar-fix.js";
import {
  ALL_MAX,
  analysisSettled,
  findingsFileContent,
  NOT_SCANNED_CHANGED,
  NOT_SCANNED_CHECKOUT,
  NOT_SCANNED_PARTIAL,
  NOT_SCANNED_UNFINISHED,
  parseReportTask,
  readAllSonarFindings,
  readRuleDescriptions,
  readSonarFindings,
  RULES_MAX,
  rulesFileContent,
  renderNotScanned,
  renderReturning,
  renderSonarReport,
  scannerUrl,
  waitForAnalysis,
  type AllFindingsResult,
  type CallOptions,
  type InfoKeys,
  type SonarListedFinding,
  type SonarSeverity,
} from "./sonar-scan.js";

/**
 * The scan of develop (#1224), as the step `sonar_scan` of release-daily runs it. It never throws and never holds the release:
 * whatever goes wrong, `sonar.md` says the code was not scanned, with a fixed reason. The token is only in the child's environment
 * and in memory; scanner output goes through a redactor before it reaches the log. Output lines hold numbers and fixed text only.
 * After a finished scan it also writes the full list of open findings (#1402); a problem there never changes `sonar.md`.
 */
export const SCAN_LIMIT_MS = 30 * 60_000;
export const WAIT_LIMIT_MS = 10 * 60_000;
export const POLL_MS = 3000;
const KILL_GRACE_MS = 5000;
export const FINDINGS_FILE = "sonar-findings.json";
/** The reason of every cancelled scan. */
export const SCAN_CANCELLED = "the scan was cancelled";
export const NOT_SCANNED_CHECKS = "the checks on develop did not pass";
/** The engine's worst cleanup is three Docker calls of 30 s each; the tool waits that long, plus the kill grace, for the end line. */
const ENGINE_CLEANUP_MS = 100_000;
/** How long the `/stop` request of the tool may take before it is cut off. */
const STOP_REQUEST_MS = 10_000;
/** The longest line the tool reads from the engine. */
const MAX_LINE = 1024 * 1024;

/** How a scanner ended. */
export type ScannerEnded = { kind: "exit"; code: number } | { kind: "missing" } | { kind: "stopped"; cancelled: boolean } | { kind: "error" };

/** What the scanner process needs: also what the engine holds for a sandboxed step. */
export interface ScannerProcessInput {
  projectDir: string;
  url: string;
  projectKey: string;
  scanner: "docker" | "local";
  image: string;
  runId: string;
  /** The environment the scanner gets, without the token. */
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  killGraceMs?: number;
  /** Asked right before the scanner starts (after any clean-up of the container): false starts nothing. */
  mayStart?: () => boolean;
}

/** The engine's launch of the scanner container (a sandboxed step cannot reach Docker): its port and one-time key. */
export interface ScanLaunch {
  port: number;
  key: string;
  /** For tests: the time limit of the `/stop` request, and the wait for the end line after it. */
  stopRequestMs?: number;
  backstopMs?: number;
}

export interface ScanInput {
  /** The run folder: `sonar.md` and `sonar-scan.log` go here. */
  runDir: string;
  /** The checkout: where the scanner runs. */
  projectDir: string;
  /** `on` scans; `fail` says not scanned with `note`; anything else is off. */
  state: string;
  note: string;
  url: string;
  projectKey: string;
  scanner: "docker" | "local";
  image: string;
  token: string;
  /** The output of the step `verify`. */
  verify: string;
  branch: string;
  runId: string;
  /** The environment the scanner gets, without the token. */
  env: NodeJS.ProcessEnv;
  /** Cancels the scan: the scanner (and its container) is stopped, and the report says so. */
  signal?: AbortSignal;
  scanMs?: number;
  waitMs?: number;
  pollMs?: number;
  /** Also read the descriptions of the rules of the findings into `sonar-rules.json` (#1482). Only the first scan of the fix loop does. */
  rules?: boolean;
  /** The scanned commit (full id): the learned rules found again are read from its CLAUDE.md or AGENTS.md (#1483). Missing: not looked up. */
  commit?: string;
  /** For tests: the instruction file at a commit. */
  instructions?: (commit: string) => InstructionsFile | undefined;
  /** For tests. */
  call?: CallOptions;
  killGraceMs?: number;
  /** Set for a step in the OS sandbox: the engine starts the scanner container (`scanner: "docker"` only). */
  launch?: ScanLaunch;
}

const fixedNote = (s: string): string => (/^[\w .,'():;/-]{1,200}$/.test(s) ? s : "SonarQube is not used for this release");

/** The container name: one per run, so a container left by an earlier attempt of the same run can be removed. */
export const containerName = (runId: string): string => `scf-scan-${runId.replace(/[^\w-]/g, "").slice(0, 40) || "run"}`;

/** Writes the file whole or not at all. */
function writeAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, file);
}

function execDocker(args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((done) => {
    execFile("docker", args, { timeout: 30_000, env }, () => done());
  });
}

type Ended = ScannerEnded;

/** Starts the scanner and waits until the process (and a container) has ended. Its output, with the token hidden, goes to `sink`. */
export async function runScannerProcess(i: ScannerProcessInput, token: string, sink: (text: string) => void, log: (s: string) => void, scanMs: number): Promise<Ended> {
  const redactor = makeRedactor([token]);
  const out = redactStream(sink, () => redactor);
  const err = redactStream(sink, () => redactor);
  const name = containerName(i.runId);
  const url = scannerUrl(i.url, i.scanner);
  const env: NodeJS.ProcessEnv = { ...i.env, SONAR_TOKEN: token };
  delete env.FOUNDRY_SONAR_TOKEN;
  const common = [`-Dsonar.projectKey=${i.projectKey}`];
  let cmd: string;
  let args: string[];
  if (i.scanner === "docker") {
    cmd = "docker";
    args = [
      "run", "--rm", "--name", name, "-e", "SONAR_TOKEN", "-e", `SONAR_HOST_URL=${url}`,
      ...(url === i.url ? [] : ["--add-host=host.docker.internal:host-gateway"]),
      "-v", `${resolve(i.projectDir)}:/usr/src`, i.image, ...common,
    ];
    // a container of an earlier attempt of this run: its client may have died before the container stopped
    await execDocker(["rm", "-f", name], i.env);
  } else {
    cmd = "sonar-scanner";
    args = [`-Dsonar.host.url=${url}`, `-Dsonar.projectBaseDir=${resolve(i.projectDir)}`, ...common];
  }
  // the checkout is checked again here: the clean-up above may have taken a while, and Docker resolves the mount after this
  if (i.mayStart && !i.mayStart()) return { kind: "error" };
  let child: ChildProcess;
  try {
    child = spawn(cmd, args, { cwd: i.projectDir, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    return { kind: "missing" };
  }
  child.stdout?.on("data", (c: Buffer) => out.write(c.toString("utf8")));
  child.stderr?.on("data", (c: Buffer) => err.write(c.toString("utf8")));
  let stopped: "limit" | "cancel" | undefined;
  let stopping: Promise<void> = Promise.resolve();
  const signalGroup = (sig: NodeJS.Signals) => {
    try {
      if (child.pid) process.kill(-child.pid, sig);
    } catch {
      // the group is gone already
    }
  };
  const grace = i.killGraceMs ?? KILL_GRACE_MS;
  let hard: NodeJS.Timeout | undefined;
  /** Stops the scanner: the container by name first (the client alone does not stop it), then the process group. */
  const stopNow = (cancelled: boolean): void => {
    if (stopped) return;
    stopped = cancelled ? "cancel" : "limit";
    log(cancelled ? "sonar: scan cancelled — stopping the scanner" : "sonar: scanner limit reached — stopping it");
    if (i.scanner === "docker") stopping = execDocker(["stop", "-t", "5", name], i.env).then(() => execDocker(["rm", "-f", name], i.env));
    signalGroup("SIGTERM");
    hard = setTimeout(() => signalGroup("SIGKILL"), grace);
  };
  const ended = new Promise<Ended>((done) => {
    child.once("error", (e: NodeJS.ErrnoException) => done(e.code === "ENOENT" ? { kind: "missing" } : { kind: "error" }));
    child.once("close", (code) => done(stopped ? { kind: "stopped", cancelled: stopped === "cancel" } : { kind: "exit", code: code ?? 1 }));
  });
  const limit = setTimeout(() => stopNow(false), scanMs);
  const onAbort = () => stopNow(true);
  if (i.signal?.aborted) onAbort();
  else i.signal?.addEventListener("abort", onAbort, { once: true });
  let result: Ended;
  try {
    result = await ended;
  } finally {
    clearTimeout(limit);
    if (hard) clearTimeout(hard);
    i.signal?.removeEventListener("abort", onAbort);
    out.end();
    err.end();
  }
  // nothing of the group may be left when the files go
  signalGroup("SIGKILL");
  await stopping;
  if (i.scanner === "docker" && result.kind === "stopped") await execDocker(["rm", "-f", name], i.env);
  return result;
}

/** The end object of the engine, when it has the shape of a `ScannerEnded`. */
function endOf(v: unknown): ScannerEnded | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  if (o.kind === "exit" && typeof o.code === "number" && Number.isSafeInteger(o.code)) return { kind: "exit", code: o.code };
  if (o.kind === "stopped" && typeof o.cancelled === "boolean") return { kind: "stopped", cancelled: o.cancelled };
  if (o.kind === "missing") return { kind: "missing" };
  if (o.kind === "error") return { kind: "error" };
  return undefined;
}

/**
 * Runs the scan through the engine's launch: `POST /scan` streams the scanner output as JSON lines and ends with an `end` line.
 * On a cancel or the limit it asks `POST /stop` and keeps reading until the end line, so the folder is not removed under a
 * container that is still stopping. Never throws.
 */
function scanThroughEngine(i: ScanInput, launch: ScanLaunch, sink: (text: string) => void, log: (s: string) => void, scanMs: number): Promise<ScannerEnded> {
  const redactor = makeRedactor([i.token]);
  return new Promise<ScannerEnded>((resolveEnd) => {
    if (i.signal?.aborted) {
      resolveEnd({ kind: "stopped", cancelled: true });
      return;
    }
    const base = { host: "127.0.0.1", port: launch.port, method: "POST", agent: false, headers: { authorization: `Bearer ${launch.key}`, "content-length": "0" } };
    let settled = false;
    let stopped: "limit" | "cancel" | undefined;
    let ended: ScannerEnded | undefined;
    let backstop: NodeJS.Timeout | undefined;
    const req = httpRequest({ ...base, path: "/scan" });
    const result = (): ScannerEnded => (stopped ? { kind: "stopped", cancelled: stopped === "cancel" } : (ended ?? { kind: "error" }));
    const onAbort = (): void => stopNow(true);
    const limit = setTimeout(() => stopNow(false), scanMs);
    const finish = (r: ScannerEnded): void => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      if (backstop) clearTimeout(backstop);
      i.signal?.removeEventListener("abort", onAbort);
      req.destroy();
      resolveEnd(r);
    };
    const sendStop = (): void => {
      const r = httpRequest({ ...base, path: "/stop", timeout: launch.stopRequestMs ?? STOP_REQUEST_MS });
      const done = (): void => {
        r.destroy();
      };
      r.on("response", (res) => {
        res.on("error", done);
        res.on("end", done);
        res.resume();
      });
      r.on("timeout", done);
      r.on("error", () => undefined);
      r.end();
    };
    function stopNow(cancelled: boolean): void {
      if (stopped || settled) return;
      stopped = cancelled ? "cancel" : "limit";
      log(cancelled ? "sonar: scan cancelled — stopping the scanner" : "sonar: scanner limit reached — stopping it");
      backstop = setTimeout(() => finish(result()), launch.backstopMs ?? (i.killGraceMs ?? KILL_GRACE_MS) + ENGINE_CLEANUP_MS);
      sendStop();
    }
    i.signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", () => finish(result()));
    req.on("response", (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        finish(result());
        return;
      }
      res.setEncoding("utf8");
      let buf = "";
      res.on("data", (chunk: string) => {
        buf += chunk;
        for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          try {
            const msg: unknown = JSON.parse(line);
            const o = typeof msg === "object" && msg !== null ? (msg as Record<string, unknown>) : {};
            if (typeof o.out === "string") sink(redactor.redact(o.out));
            else if ("end" in o) ended = endOf(o.end);
          } catch {
            ended = undefined;
          }
        }
        if (buf.length > MAX_LINE) finish({ kind: "error" });
      });
      res.on("error", () => finish(result()));
      res.on("close", () => finish(result()));
    });
    req.end();
  });
}

/**
 * The HEAD commit of the git checkout that is `dir` itself (not a folder inside another checkout), when its tracked files are
 * unchanged; undefined otherwise. The tests only pass on a clean tree, so a changed checkout is not the one that was tested.
 */
export function gitHead(dir: string): string | undefined {
  try {
    const opts: ExecFileSyncOptionsWithStringEncoding = { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 };
    const top = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], opts).trim();
    if (realpathSync(top) !== realpathSync(dir)) return undefined;
    const changed = execFileSync("git", ["-C", dir, "status", "--porcelain", "--untracked-files=no"], opts).trim();
    if (changed !== "") return undefined;
    const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], opts).trim();
    return /^[0-9a-f]{40}$/.test(head) ? head : undefined;
  } catch {
    return undefined;
  }
}

/** `dir` when it is a clean checkout at the commit the tests passed; undefined otherwise, or when the commit is unknown. */
export function testedCheckout(dir: string, sha: string | undefined, headOf: (dir: string) => string | undefined = gitHead): string | undefined {
  return sha !== undefined && /^[0-9a-f]{40}$/.test(sha) && headOf(dir) === sha ? dir : undefined;
}

/** What the list step needs: the reads (asked once each), the settled check, the cancel signal and the file's content. */
export interface FindingsListSource {
  read: () => Promise<AllFindingsResult>;
  settled: () => Promise<boolean>;
  signal?: AbortSignal;
  content: (findings: SonarListedFinding[], info: InfoKeys) => string;
}

/**
 * Writes the list of open findings whole or not at all, and returns one output line. Nothing is written unless the read is
 * complete, the analysis is still settled and the scan was not cancelled. It never throws: the report is already written,
 * and nothing here may change it.
 */
export async function publishFindingsList(file: string, src: FindingsListSource): Promise<string> {
  const none = (why: string) => `sonar: no findings list — ${why}`;
  const cancelled = SCAN_CANCELLED;
  try {
    const read = await src.read();
    if (src.signal?.aborted) return none(cancelled);
    if (!read.ok) return none(read.why === "too-many" ? `more than ${ALL_MAX} open findings` : "could not be read in full");
    const settled = await src.settled();
    if (src.signal?.aborted) return none(cancelled);
    if (!settled) return none("the analysis changed");
    writeAtomic(file, src.content(read.findings, read));
    const of = (s: SonarSeverity) => `${s} ${read.findings.filter((f) => f.severity === s).length}`;
    return `sonar: findings list — ${read.findings.length} open findings (${of("Blocker")}, ${of("High")}, ${of("Medium")}, ${of("Low")})`;
  } catch {
    for (const left of [`${file}.tmp`, file]) {
      try {
        rmSync(left, { force: true });
      } catch {
        // it cannot be removed (such as a folder in its place); the line below says that there is no list
      }
    }
    return none("it could not be written");
  }
}

/** The list of the finished analysis `task`, read and written through `publishFindingsList`. */
function writeFindingsList(i: ScanInput, task: string, listed: (findings: SonarListedFinding[]) => void): Promise<string> {
  const call: CallOptions = { ...i.call, ...(i.signal ? { signal: i.signal } : {}) };
  return publishFindingsList(join(i.runDir, FINDINGS_FILE), {
    read: () => readAllSonarFindings(i.url, i.token, i.projectKey, call),
    settled: () => analysisSettled(i.url, i.token, i.projectKey, task, call),
    signal: i.signal,
    content: (findings, info) => {
      listed(findings);
      return findingsFileContent(findings, i.projectKey, i.branch, task, { token: i.token, url: i.url }, { ...info, commit: i.commit });
    },
  });
}

/** The descriptions of the rules of the findings (#1482), written whole or not at all. It never throws; a problem here is one log line. */
async function writeRulesFile(i: ScanInput, findings: SonarListedFinding[]): Promise<string> {
  const file = join(i.runDir, RULES_FILE);
  try {
    const call: CallOptions = { ...i.call, ...(i.signal ? { signal: i.signal } : {}) };
    const rules = await readRuleDescriptions(i.url, i.token, candidateRules(findings, RULES_MAX), call);
    if (i.signal?.aborted) return "sonar: no rule descriptions — the scan was cancelled";
    writeAtomic(file, rulesFileContent(rules, { token: i.token, url: i.url }));
    return `sonar: rule descriptions — ${rules.size} rules`;
  } catch {
    try {
      rmSync(file, { force: true });
    } catch {
      // nothing more to do: the fix loop learns nothing without the file
    }
    return "sonar: no rule descriptions — they could not be written";
  }
}

/** Reads the git output of `dir` (a checkout); the git calls are the only I/O of `returningPart` when no test hook is given. */
const gitIn = (dir: string): GitRead => (args) =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, maxBuffer: 2 * INSTRUCTIONS_MAX });

/** The part of `sonar.md` for open findings whose rule has a learned line (#1483). It never throws; any problem gives no part. */
export function returningPart(i: ScanInput): { text: string; count: number } {
  const none = { text: "", count: 0 };
  try {
    if (!i.commit) return none;
    const file = (i.instructions ?? ((c: string) => instructionsAt(c, gitIn(i.projectDir))))(i.commit);
    if (!file) return none;
    const section = parseRulesSection(file.content);
    if (section.state !== "ok") return none;
    const listed = parseFindingsFile(readFileSync(join(i.runDir, FINDINGS_FILE), "utf8"));
    if (!listed) return none;
    const found = returningFindings(listed, section);
    return { text: renderReturning(found, file.name, makeRedactor([i.token])), count: found.length };
  } catch {
    return none;
  }
}

/** Runs the whole step. Returns the lines for the step output. */
export async function runSonarScan(i: ScanInput): Promise<string[]> {
  const report = join(i.runDir, "sonar.md");
  // no checkout chosen: nothing is removed in the working folder
  const work = i.projectDir ? join(i.projectDir, ".scannerwork") : undefined;
  const lines: string[] = [];
  const log = (s: string) => lines.push(s);
  // a list of an earlier attempt must never be read
  try {
    rmSync(join(i.runDir, FINDINGS_FILE), { force: true });
    rmSync(join(i.runDir, RULES_FILE), { force: true });
  } catch {
    log("sonar: could not remove the old findings list");
  }
  if (i.state !== "on" && i.state !== "fail") {
    return [...lines, `sonar: off — ${fixedNote(i.note)}; the release runs as before`];
  }
  const finish = (reason: string): string[] => {
    try {
      writeAtomic(report, renderNotScanned(reason, i.branch));
    } catch {
      // sonar.md stays as it was: release_pr then says the scan produced no report
    }
    return [...lines, `sonar: NOT SCANNED — ${reason}; the release goes on`];
  };
  try {
    mkdirSync(i.runDir, { recursive: true });
    writeAtomic(report, renderNotScanned(NOT_SCANNED_UNFINISHED, i.branch));
    if (i.state === "fail") return finish(fixedNote(i.note));
    if (!/^CHECKS: yes\s*$/m.test(i.verify)) return finish(NOT_SCANNED_CHECKS);
    if (i.signal?.aborted) return finish(SCAN_CANCELLED);
    if (!i.projectDir || !work) return finish(NOT_SCANNED_CHECKOUT);
    // an earlier attempt must never be read
    rmSync(work, { recursive: true, force: true });
    const checked = await checkSonar(i.url, i.token, i.call);
    if (i.signal?.aborted) return finish(SCAN_CANCELLED);
    if (checked.state === "unreachable") return finish(checked.message);
    if (checked.state === "wrong-token") return finish("the server does not accept the token");
    if (checked.state === "missing-rights") return finish("the token may not run analyses");
    const sink = (text: string) => {
      try {
        appendFileSync(join(i.runDir, "sonar-scan.log"), text, { mode: 0o600 });
      } catch {
        // the log is a help only; a full disk must not stop the scan
      }
    };
    const scanMs = i.scanMs ?? SCAN_LIMIT_MS;
    const ran = i.scanner === "docker" && i.launch ? await scanThroughEngine(i, i.launch, sink, log, scanMs) : await runScannerProcess(i, i.token, sink, log, scanMs);
    if (ran.kind === "missing") return finish(i.scanner === "docker" ? "Docker is not available" : "the scanner (sonar-scanner) is not installed");
    if (ran.kind === "stopped") return finish(ran.cancelled ? SCAN_CANCELLED : "the scanner ran too long and was stopped");
    if (ran.kind === "error") return finish("the scanner could not be started");
    if (ran.code !== 0) return finish(`the scanner failed (exit code ${ran.code})`);
    let task: string | undefined;
    try {
      task = parseReportTask(readFileSync(join(work, "report-task.txt"), "utf8"));
    } catch {
      task = undefined;
    }
    if (!task) return finish("the scanner left no analysis task");
    const call: CallOptions = { ...i.call, ...(i.signal ? { signal: i.signal } : {}) };
    const state = await waitForAnalysis(i.url, i.token, task, { ...call, limitMs: i.waitMs ?? WAIT_LIMIT_MS, pollMs: i.pollMs ?? POLL_MS });
    if (state === "cancelled" || i.signal?.aborted) return finish(SCAN_CANCELLED);
    if (state === "failed") return finish("the server could not finish the analysis");
    if (state === "timeout") return finish("the analysis did not finish in time");
    if (state === "unreadable") return finish("the analysis state could not be read");
    // the findings must be those of this analysis: the project is settled on it before and after they are read
    const settledBefore = await analysisSettled(i.url, i.token, i.projectKey, task, call);
    if (i.signal?.aborted) return finish(SCAN_CANCELLED);
    if (!settledBefore) return finish(NOT_SCANNED_CHANGED);
    const read = await readSonarFindings(i.url, i.token, i.projectKey, call);
    if (i.signal?.aborted) return finish(SCAN_CANCELLED);
    if (!read.ok) return finish(NOT_SCANNED_PARTIAL);
    const settledAfter = await analysisSettled(i.url, i.token, i.projectKey, task, call);
    if (i.signal?.aborted) return finish(SCAN_CANCELLED);
    if (!settledAfter) return finish(NOT_SCANNED_CHANGED);
    const scanReport = renderSonarReport(read.findings, i.projectKey, i.branch, makeRedactor([i.token]));
    writeAtomic(report, scanReport);
    const got: { findings?: SonarListedFinding[] } = {};
    log(await writeFindingsList(i, task, (f) => void (got.findings = f)));
    if (got.findings && existsSync(join(i.runDir, FINDINGS_FILE))) {
      const part = returningPart(i);
      if (part.count > 0) {
        try {
          writeAtomic(report, `${scanReport}\n${part.text}`);
          log(`sonar: found again — ${part.count} open findings of rules with a learned rule`);
        } catch {
          // sonar.md stays as it was
        }
      }
    }
    if (i.rules && got.findings && existsSync(join(i.runDir, FINDINGS_FILE))) log(await writeRulesFile(i, got.findings));
    const c = read.findings.counts;
    return [...lines, `sonar: scanned — ${read.findings.total} open findings (Blocker ${c.Blocker}, High ${c.High}, Medium ${c.Medium}, Low ${c.Low}, Info ${c.Info})`];
  } catch {
    return finish("the scan tool failed");
  } finally {
    try {
      if (work && existsSync(work)) rmSync(work, { recursive: true, force: true });
    } catch {
      lines.push("sonar: could not remove .scannerwork");
    }
  }
}
