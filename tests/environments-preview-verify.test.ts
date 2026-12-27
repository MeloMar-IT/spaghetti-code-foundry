// Verification of saved "ready" previews (#1791): every ordering as a row of a table. The records are written to the file,
// `tick()` is called directly, the clock is a number.
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextStep } from "../src/next-step.js";
import { statusBody } from "../src/queue/status-comment.js";
import type { DeployGitHub } from "../src/environments/deploy-github.js";
import { PreviewEnvService, VERIFY_FIRST_MS, VERIFY_MAX_MS } from "../src/environments/preview.js";
import { previewDeploysPath, previewOf, previewRecordOf, readPreviews, type PreviewRecord } from "../src/environments/preview-store.js";
import type { DeploymentReader } from "../src/environments/read.js";

const REPO = "acme/app";
const SHAS = { A: "a".repeat(40), B: "b".repeat(40) };
type Commit = keyof typeof SHAS;
const START = Date.parse("2030-01-01T00:00:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const link = (c: Commit, n = "") => `https://${c.toLowerCase()}${n}.example.invalid`;

/** One deployment, newest first: the commit and what its newest status says. "new" is a success with another link. */
type Dep = `${Commit}:${"ok" | "new" | "running" | "nolink" | "http"}`;
type Step =
  | ["env", ...Dep[]] // what GitHub says from now on
  | ["down"] // every read fails from now on
  | ["tick"]
  | ["wait", number] // the clock, then a tick
  | ["restart"] // a new service: nothing is remembered
  | ["branch", Commit] // a run waits with its branch at this commit
  | ["token", boolean]
  | ["writes", boolean]
  | ["shown", Commit, string?] // ready with its link
  | ["hidden", Commit] // queued, no link
  | ["sent", ...Commit[]];

interface Row {
  name: string;
  /** The saved records, oldest first. */
  saved?: Array<Partial<PreviewRecord> & { c: Commit }>;
  age?: number;
  steps: Step[];
}

const later: Step = ["wait", VERIFY_MAX_MS];

const ROWS: Row[] = [
  { name: "restart, the commit is served", steps: [["env", "A:ok"], ["hidden", "A"], ["tick"], ["shown", "A"]] },
  { name: "an eight-day-old record, first seen in progress", age: 8 * DAY, steps: [["env", "A:running"], ["tick"], ["hidden", "A"], ["env", "A:ok"], ["wait", VERIFY_FIRST_MS], ["shown", "A"]] },
  { name: "an eight-day-old record, first read fails", age: 8 * DAY, steps: [["down"], ["tick"], ["hidden", "A"], ["env", "A:ok"], ["wait", VERIFY_FIRST_MS], ["shown", "A"]] },
  { name: "in progress for days", steps: [["env", "A:running"], ["tick"], ["wait", DAY], ["wait", DAY], ["wait", 8 * DAY], ["env", "A:ok"], later, ["shown", "A"]] },
  { name: "restart while waiting for the next turn", steps: [["env", "A:running"], ["tick"], ["env", "A:ok"], ["tick"], ["hidden", "A"], ["restart"], ["tick"], ["shown", "A"]] },
  { name: "restart after it was verified", steps: [["env", "A:ok"], ["tick"], ["restart"], ["hidden", "A"], ["down"], ["tick"], ["hidden", "A"], ["env", "A:ok"], later, ["shown", "A"]] },
  { name: "another commit is served, then this one again", steps: [["env", "B:ok", "A:ok"], ["tick"], ["hidden", "A"], ["env", "A:ok", "B:ok"], later, ["shown", "A"]] },
  { name: "two saved commits, the newer one is served", saved: [{ c: "A" }, { c: "B" }], steps: [["env", "B:ok", "A:ok"], ["tick"], ["shown", "B"], ["hidden", "A"], later, ["hidden", "A"]] },
  { name: "two saved commits, the old one redeployed", saved: [{ c: "A" }, { c: "B" }], steps: [["env", "A:ok", "B:ok"], ["tick"], ["shown", "A"], ["hidden", "B"]] },
  { name: "a newer deployment in progress, the old success still serves", steps: [["env", "B:running", "A:ok"], ["tick"], ["shown", "A"]] },
  { name: "a newer commit that failed", saved: [{ c: "A" }, { c: "B", state: "failed", url: undefined }], steps: [["env", "A:ok"], ["tick"], ["shown", "A"]] },
  {
    name: "the branch went back and the read fails: withheld, nothing written or sent",
    saved: [{ c: "A" }, { c: "B" }],
    steps: [["env", "A:ok"], ["tick"], ["shown", "A"], ["down"], ["branch", "A"], ["tick"], ["hidden", "A"], ["sent"], ["env", "A:ok"], ["wait", VERIFY_FIRST_MS], ["shown", "A"], ["sent"]],
  },
  {
    name: "the branch went back, restart during the outage, the old commit is served",
    saved: [{ c: "A" }, { c: "B" }], age: 8 * DAY,
    steps: [["down"], ["branch", "A"], ["tick"], ["restart"], ["branch", "A"], ["tick"], ["hidden", "A"], ["env", "A:ok"], later, ["shown", "A"], ["sent"]],
  },
  { name: "the branch went back and the other commit is served: sent again", saved: [{ c: "A" }, { c: "B" }], steps: [["env", "B:ok"], ["branch", "A"], ["tick"], ["hidden", "A"], ["sent", "A"]] },
  { name: "a new link that cannot be written stays hidden until it is", steps: [["env", "A:new"], ["writes", false], ["tick"], ["hidden", "A"], ["writes", true], later, ["shown", "A", link("A", "2")]] },
  { name: "a new link that cannot be written, then a restart", steps: [["env", "A:new"], ["writes", false], ["tick"], ["restart"], ["hidden", "A"], ["writes", true], ["tick"], ["shown", "A", link("A", "2")]] },
  { name: "the same link needs no write", steps: [["env", "A:ok"], ["writes", false], ["tick"], ["shown", "A"]] },
  { name: "no token at first", steps: [["env", "A:ok"], ["token", false], ["tick"], ["hidden", "A"], ["token", true], ["tick"], ["shown", "A"]] },
  { name: "an old record without run id and link", saved: [{ c: "A", url: undefined, ghRunId: undefined }], steps: [["env", "A:ok"], ["tick"], ["shown", "A"]] },
  { name: "a success without a link, then with one", steps: [["env", "A:nolink"], ["tick"], ["hidden", "A"], ["env", "A:ok"], later, ["shown", "A"]] },
  { name: "a link that is not https, then one that is", steps: [["env", "A:http"], ["tick"], ["hidden", "A"], ["env", "A:ok"], later, ["shown", "A"]] },
];

let home: string;
let savedHome: string | undefined;
let now: number;
let env: Dep[] | "down";
let reads: number;
let sent: string[];
let token: boolean;
let branch: Commit | undefined;
let service: PreviewEnvService;

const reader: DeploymentReader = {
  async deployments() {
    reads++;
    if (env === "down") throw new Error("down");
    return env.map((d, i) => ({ id: i + 1, sha: SHAS[d[0] as Commit], created_at: "2030-01-01T00:00:00Z" }));
  },
  async statuses(_repo, id) {
    const [c, what] = (env as Dep[])[Number(id) - 1]!.split(":") as [Commit, string];
    const url = { ok: link(c), new: link(c, "2"), http: "http://a.example.invalid", nolink: undefined, running: undefined }[what];
    return [{ state: what === "running" ? "in_progress" : "success", environment_url: url, created_at: "2030-01-01T00:00:00Z" }];
  },
};
const github: DeployGitHub = {
  branchCommit: async () => SHAS[branch!],
  contains: async () => false,
  dispatch: async (_r, _w, body) => (sent.push(body.inputs.ref!), {}),
  run: async () => ({}),
  listRuns: async () => ({}),
};

function make(): PreviewEnvService {
  branch = undefined;
  return new PreviewEnvService({
    home, reader, now: () => now, github: () => github, paused: () => false,
    token: async () => (token ? { state: "stored", value: "fake" } : { state: "missing" }),
    candidates: () =>
      branch ? [{ runId: "run-1", githubRepo: REPO, issue: 12, branch: "feature/12", name: "preview", environment: { name: "preview", github_environment: "Preview", workflow: "preview.yml" } }] : [],
  });
}

function save(records: NonNullable<Row["saved"]>, age: number): void {
  const commits = records.map(({ c, ...over }, i) => {
    const at = new Date(START - age + i * MIN).toISOString();
    return {
      id: randomUUID(), issue: 12, runId: "run-1", environment: "preview", githubEnvironment: "preview-12", workflow: "preview.yml", branch: "feature/12",
      commit: SHAS[c], by: "cli", startedAt: at, checkedAt: at, state: "ready", url: link(c), ghRunId: 1, ...over,
    };
  });
  // an entry this version cannot read is in the list too
  writeFileSync(previewDeploysPath(), JSON.stringify({ version: 1, repos: { [REPO]: { "12": { commits: [{ from: "another version" }, ...commits] } } } }));
}

async function run(step: Step): Promise<void> {
  switch (step[0]) {
    case "env": env = step.slice(1) as Dep[]; return;
    case "down": env = "down"; return;
    case "tick": return service.tick();
    case "wait": now += step[1]; return service.tick();
    case "restart": await service.stop(); service = make(); return;
    case "branch": branch = step[1]; return;
    case "token": token = step[1]; return;
    case "writes": chmodSync(home, step[1] ? 0o700 : 0o500); return;
    case "sent": expect(sent).toEqual(step.slice(1).map((c) => SHAS[c as Commit])); return;
    case "shown":
      expect(previewOf(REPO, 12, { commit: SHAS[step[1]] })).toMatchObject({ state: "ready", url: step[2] ?? link(step[1]) });
      return;
    case "hidden": {
      const v = previewOf(REPO, 12, { commit: SHAS[step[1]] });
      expect(v?.state).toBe("queued");
      expect(v).not.toHaveProperty("url");
      // the saved record is not rewritten: it stays "ready" until it is verified or replaced
      if (!sent.includes(SHAS[step[1]])) expect(previewRecordOf(readPreviews(), REPO, 12, SHAS[step[1]])?.state).toBe("ready");
    }
  }
}

beforeEach(() => {
  savedHome = process.env.FACTORY_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "preview-verify-")));
  process.env.FACTORY_HOME = home;
  now = START;
  env = [];
  reads = 0;
  sent = [];
  token = true;
});
afterEach(async () => {
  await service.stop();
  chmodSync(home, 0o700);
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

describe("verifying a saved ready preview", () => {
  it.each(ROWS)("$name", async ({ saved = [{ c: "A" }], age = 0, steps }) => {
    save(saved, age);
    service = make();
    for (const step of steps) await run(step);
  });

  it("asks again after 1 minute, then twice as long each time, at most 1 hour apart, and stops once verified", async () => {
    save([{ c: "A" }], 0);
    service = make();
    env = ["A:running"];
    const at: number[] = [];
    for (; now <= START + 200 * MIN; now += MIN / 2) {
      const before = reads;
      await service.tick();
      if (reads > before) at.push((now - START) / MIN);
    }
    expect(at).toEqual([0, 1, 3, 7, 15, 31, 63, 123, 183]);
    env = ["A:ok"];
    now += VERIFY_MAX_MS;
    await service.tick();
    const done = reads;
    now += DAY;
    await service.tick();
    expect(reads).toBe(done);
  });
});

describe("a process that only verifies (scf watch, #1914)", () => {
  let candidateCalls = 0;
  const verifyOnly = (rd: DeploymentReader = reader): PreviewEnvService =>
    new PreviewEnvService({
      home, reader: rd, now: () => now, github: () => github, paused: () => false, verifyOnly: true,
      token: async () => ({ state: "stored", value: "fake" }),
      candidates: () => {
        candidateCalls++;
        return [];
      },
    });
  const bytes = (): string => readFileSync(previewDeploysPath(), "utf8");

  beforeEach(() => {
    candidateCalls = 0;
    service = make(); // so afterEach has a service to stop
  });

  it("shows a saved ready preview with its link in a status comment after one check, and starts nothing", async () => {
    save([{ c: "A" }], 0);
    env = ["A:ok"];
    service = verifyOnly();
    expect(previewOf(REPO, 12)?.state).toBe("queued");
    await service.tick();
    expect(previewOf(REPO, 12)).toMatchObject({ state: "ready", url: link("A") });
    const issueUrl = `https://github.com/${REPO}/issues/12`;
    const next = nextStep("questions", { repo: REPO, issue: 12, title: "T", runId: "r1" }, { watched: true, issueUrl });
    const body = statusBody(next, issueUrl, undefined, undefined, undefined, undefined, previewOf(REPO, 12), 12);
    expect(body).toContain(`- **Preview:** [preview-12](${link("A")})`);
    expect(candidateCalls).toBe(0);
    expect(sent).toEqual([]);
  });

  it("writes nothing: a starting record, an old queued record and a new link are left as they are", async () => {
    save([{ c: "B", state: "queued", url: undefined }, { c: "A", commit: "c".repeat(40), state: "starting", url: undefined }, { c: "A" }], 21 * MIN);
    env = ["A:new"];
    service = verifyOnly();
    const before = bytes();
    await service.tick();
    expect(reads).toBeGreaterThan(0);
    expect(bytes()).toBe(before);
    expect(previewOf(REPO, 12, { commit: SHAS.A })?.state).toBe("queued");
    expect(candidateCalls).toBe(0);
    expect(sent).toEqual([]);
  });

  it("checks at most 30 environments a check; the rest are shown after the next one", async () => {
    const at = new Date(START).toISOString();
    const issues: Record<string, unknown> = {};
    for (let n = 1; n <= 31; n++) {
      issues[String(n)] = {
        commits: [{ id: randomUUID(), issue: n, runId: "run-1", environment: "preview", githubEnvironment: `preview-${n}`, workflow: "preview.yml", branch: `feature/${n}`, commit: SHAS.A, by: "cli", startedAt: at, checkedAt: at, state: "ready", url: link("A"), ghRunId: 1 }],
      };
    }
    writeFileSync(previewDeploysPath(), JSON.stringify({ version: 1, repos: { [REPO]: issues } }));
    env = ["A:ok"];
    service = verifyOnly();
    const shown = (): number => Array.from({ length: 31 }, (_, i) => previewOf(REPO, i + 1)?.state).filter((s) => s === "ready").length;
    await service.tick();
    expect(shown()).toBe(30);
    await service.tick();
    expect(shown()).toBe(31);
  });

  it("stop() waits for a read that is still pending, and writes nothing", async () => {
    save([{ c: "A" }], 0);
    let release: () => void = () => undefined;
    let started: () => void = () => undefined;
    const reading = new Promise<void>((r) => (started = r));
    const slow: DeploymentReader = {
      deployments: async () => {
        started();
        await new Promise<void>((r) => (release = r));
        return [{ id: 1, sha: SHAS.A, created_at: "2030-01-01T00:00:00Z" }];
      },
      statuses: reader.statuses,
    };
    env = ["A:ok"];
    service = verifyOnly(slow);
    const before = bytes();
    const tick = service.tick();
    await reading;
    let stopped = false;
    const stopping = service.stop().then(() => (stopped = true));
    await new Promise<void>((r) => setImmediate(r));
    expect(stopped).toBe(false);
    release();
    await Promise.all([stopping, tick]);
    expect(stopped).toBe(true);
    expect(bytes()).toBe(before);
  });
});
