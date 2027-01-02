// test-budget: an end-to-end file: one real server is started once for all 89 cases (its sign-ins, runs and flows), so the file takes about 45 s alone; splitting it would start the server again per file.
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The redaction boundary is faked for one placeholder that stands for a secret-like reason (#1721); every other text goes to the real function.
vi.mock("../src/fast-scan.js", async (importOriginal) => {
  const m = await importOriginal<typeof import("../src/fast-scan.js")>();
  return { ...m, hideTokens: (s: string) => (s.includes("FAKE-SECRET-PLACEHOLDER") ? "[redacted]" : m.hideTokens(s)) };
});
import { parse, stringify } from "yaml";
import { userCommand } from "../src/auth/cli.js";
import { auditPath } from "../src/auth/audit.js";
import { reposPath } from "../src/auth/repos.js";
import { readRunDockerAllowed } from "../src/containers/run-docker.js";
import { environmentReadsCached, repoEnvironments, type DeploymentReader } from "../src/environments/read.js";
import { parseFlow } from "../src/flow/load.js";
import { emptyRedactor } from "../src/credentials/redact.js";
import { controllerSuggestionsPath, offerControllerSuggestion, suggestionKey } from "../src/repos/controller-suggestions.js";
import { addRepoWatcher, listRepoWatchers, removeRepoWatcher } from "../src/repos/watchers.js";
import { HttpError } from "../src/server/http.js";
import { disposeWorkspaces, supplyWorkspaces } from "../src/workspaces/list.js";
import { RULES, authorizePlugin, checkReleaseRef, findPluginRule, findRule, isReleaseBuildFlow, neverGranted, permissionTable, ruleKey, serviceAllows } from "../src/server/permissions.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { TEST_PASSWORD, signInAs, type TestSession } from "./helpers/session.js";

let base: string;
let tmp: string;
let repo: string;
let runsDir: string;
let close: () => void;
let ctx: Awaited<ReturnType<typeof startTestServer>>["ctx"];
let kc: FakeKeychain;
let saved: string | undefined;
let savedCodex: string | undefined;
let admin: TestSession;
let ann: TestSession;
let bob: TestSession;
let cy: TestSession;
const logs: string[] = [];

const WALK = `name: walk
workspace: empty
publish:
  enabled: true
steps:
  - {id: say, type: shell, run: "echo hi"}
  - {id: gate, type: approval, message: "Go?"}
`;
/** A published flow; `inputs` are the variables users fill in. */
const PUBLISH = (inputs: string[] = []) => `publish:\n  enabled: true\n${inputs.length ? `  vars:\n${inputs.map((i) => `    ${i}: {mode: input}\n`).join("")}` : ""}`;
const QUICK = (name: string, extra = "", workspace = "empty", inputs: string[] = []) =>
  `name: ${name}\nworkspace: ${workspace}\n${extra}${PUBLISH(inputs)}steps:\n  - {id: a, type: shell, run: "true"}\n`;
/** A flow that is not published. */
const PRIVATE = (name: string) => `name: ${name}\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: "true"}\n`;

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  savedCodex = process.env.FACTORY_CODEX_BIN;
  process.env.FACTORY_CODEX_BIN = resolve("tests/fixtures/fake-codex.mjs");
  tmp = mkdtempSync(join(tmpdir(), "perm-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  kc = fakeKeychain();
  repo = join(tmp, "repo");
  runsDir = join(tmp, "runs");
  mkdirSync(repo);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "init");
  ({ close, ctx, base } = await startTestServer({
    repo,
    runsDir,
    claudeBin: resolve("tests/fixtures/fake-claude.mjs"),
    watchers: false,
    log: (m) => void logs.push(m),
  }));
  admin = await signInAs(base);
  ann = await signInAs(base, { name: "Ann", email: "ann@example.com", role: "user" });
  bob = await signInAs(base, { name: "Bob", email: "bob@example.com", role: "user" });
  cy = await signInAs(base, { name: "Cy", email: "cy@example.com", role: "user" });
  expect((await call(ann, "POST", "/api/repos", { name: "acme/app" })).status).toBe(201);
  expect((await call(bob, "POST", "/api/repos", { name: "other/thing" })).status).toBe(201);
  expect((await call(admin, "PUT", "/api/flows/walk", { yaml: WALK, scope: "repo" })).status).toBe(200);
});
afterAll(() => {
  close();
  kc.remove();
  if (savedCodex === undefined) delete process.env.FACTORY_CODEX_BIN;
  else process.env.FACTORY_CODEX_BIN = savedCodex;
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

async function call(who: TestSession, method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
  const r = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...who.headers(method), ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  const json = () => JSON.parse(text);
  return { status: r.status, text, json, error: () => (JSON.parse(text) as { error?: string }).error };
}

/** The status of a stream call; the stream is closed as soon as the headers are there. */
async function streamStatus(who: TestSession, path: string) {
  const ctl = new AbortController();
  const r = await fetch(base + path, { headers: who.headers(), signal: ctl.signal });
  const status = r.status;
  const type = r.headers.get("content-type") ?? "";
  const text = status === 200 ? "" : await r.text();
  ctl.abort();
  return { status, type, text };
}

/** Starts the walk flow as `who` and waits until it waits for approval. */
async function waitingRun(who: TestSession): Promise<string> {
  const r = await call(who, "POST", "/api/runs", { flow: "walk", task: "walk" });
  expect(r.status).toBe(201);
  const { runId } = r.json() as { runId: string };
  const s = await ctx.scheduler.wait(runId);
  expect(s?.status).toBe("waiting");
  return runId;
}

const runJson = (id: string) => JSON.parse(readFileSync(join(runsDir, id, "run.json"), "utf8"));
const UNKNOWN = "00000000-0000-4000-8000-000000000000";

interface Example {
  path: string;
  body?: unknown;
  user: number;
  admin: number;
}
const no = (path: string, admin: number, body?: unknown): Example => ({ path, body, user: 403, admin });
const EXAMPLES: Record<string, Example> = {
  "GET info": no("info", 200),
  "GET config": no("config", 200),
  "GET plugins": no("plugins", 200),
  "GET connectors": no("connectors", 200),
  "GET plugins/ui": { path: "plugins/ui", user: 200, admin: 200 },
  "PUT config": no("config", 400, { concurrency: 0 }),
  "GET settings": no("settings", 200),
  "POST settings/reset": no("settings/reset", 400, {}),
  "GET settings/backups": no("settings/backups", 200),
  "POST settings/backups/:id/undo": no("settings/backups/00000000-0000-4000-8000-000000000000/undo", 404, {}),
  "GET restart": no("restart", 200),
  "GET busy": no("busy", 200),
  "POST busy": no("busy", 400, { hours: 0 }),
  "DELETE busy": no("busy", 200),
  "POST restart": no("restart", 409, {}),
  "DELETE restart": no("restart", 409),
  "GET watchers": no("watchers", 200),
  "POST watchers/:id/tick": no("watchers/x/tick", 400, {}),
  "POST watchers/:id/pause": no("watchers/x/pause", 404, {}),
  "POST watchers/:id/resume": no("watchers/x/resume", 404, {}),
  "GET monitor": no("monitor", 200),
  "POST monitor/off": no("monitor/off", 200, {}),
  "POST monitor/on": no("monitor/on", 200, {}),
  "POST monitor/mutes": no("monitor/mutes", 400, {}),
  "DELETE monitor/mutes/:id": no("monitor/mutes/0000000000000000", 404),
  "POST monitor/retry": no("monitor/retry", 400, {}),
  "GET monitor/findings/:id": no("monitor/findings/0000000000000000", 404),
  "GET monitor/trends": no("monitor/trends", 200),
  "POST monitor/story": no("monitor/story", 400, {}),
  "POST clean": no("clean", 200, {}),
  "GET providers": no("providers", 200),
  "GET agent-roles": no("agent-roles", 200),
  "PUT agent-roles": no("agent-roles", 400, { coder: 5 }),
  "GET admin/repos/:id/agent-roles": no(`admin/repos/${UNKNOWN}/agent-roles`, 404),
  "PUT admin/repos/:id/agent-roles": no(`admin/repos/${UNKNOWN}/agent-roles`, 404, { coder: null }),
  "GET setup-check": no("setup-check", 200),
  "POST onboarding/sign-in": no("onboarding/sign-in", 400, {}),
  "POST onboarding/test-call": no("onboarding/test-call", 400, {}),
  "GET onboarding/progress": { path: "onboarding/progress", user: 200, admin: 200 },
  "PUT onboarding/progress": { path: "onboarding/progress", body: {}, user: 400, admin: 400 },
  "DELETE onboarding/progress": { path: "onboarding/progress", user: 200, admin: 200 },
  "GET onboarding/agents": no("onboarding/agents", 200),
  "PUT onboarding/agents": no("onboarding/agents", 400, {}),
  "GET starters": no("starters", 200),
  "POST starters/:id/project": no("starters/website/project", 400, {}),
  "POST providers/test": no("providers/test", 400, {}),
  "GET evals": no("evals", 200),
  "GET stats": no("stats", 200),
  "GET flows": { path: "flows", user: 200, admin: 200 },
  "GET flows/:name": no("flows/walk", 200),
  "PUT flows/:name": no("flows/walk", 400, {}),
  "DELETE flows/:name": no("flows/nope", 404),
  "GET promotions": no("promotions", 200),
  "POST promotions": no("promotions", 400, {}),
  "GET blocks": no("blocks", 200),
  "PUT blocks/:id": no("blocks/x", 400, {}),
  "DELETE blocks/:id": no("blocks/nope", 404),
  "POST validate": no("validate", 200, {}),
  "POST generate": no("generate", 400, {}),
  "GET queue": { path: "queue", user: 200, admin: 200 },
  "GET runs": { path: "runs", user: 200, admin: 200 },
  "GET run-owners": { path: "run-owners", user: 403, admin: 200 },
  "GET run-filters": { path: "run-filters", user: 200, admin: 200 },
  "GET outcomes": { path: "outcomes", user: 200, admin: 200 },
  "GET delivery-measures": { path: "delivery-measures", user: 200, admin: 200 },
  "GET reliability": no("reliability", 200),
  "GET reliability/week": no("reliability/week", 200),
  "GET reliability/rounds": no("reliability/rounds", 200),
  "POST reliability/override": no("reliability/override", 400, {}),
  "GET test-times": { path: "test-times", user: 200, admin: 200 },
  "GET autonomy": { path: "autonomy", user: 403, admin: 200 },
  "GET autonomy/history": { path: "autonomy/history", user: 403, admin: 200 },
  "POST autonomy/promote": no("autonomy/promote", 400, {}),
  "POST autonomy/approve": no("autonomy/approve", 400, {}),
  "POST autonomy/demote": no("autonomy/demote", 400, {}),
  "POST runs": { path: "runs", body: {}, user: 400, admin: 400 },
  "GET runs/:id": { path: "runs/nope", user: 404, admin: 404 },
  "GET runs/:id/issue-limit": no("runs/nope/issue-limit", 404),
  "PUT runs/:id/issue-limit": no("runs/nope/issue-limit", 404, { limitUsd: 1 }),
  "POST runs/:id/cancel": { path: "runs/nope/cancel", body: {}, user: 404, admin: 200 },
  "POST runs/:id/not-now": { path: "runs/nope/not-now", body: {}, user: 404, admin: 404 },
  "POST runs/:id/archive": { path: "runs/nope/archive", body: {}, user: 404, admin: 404 },
  "POST runs/:id/unarchive": { path: "runs/nope/unarchive", body: {}, user: 404, admin: 404 },
  "POST runs/:id/resume": { path: "runs/nope/resume", body: {}, user: 404, admin: 404 },
  "POST runs/:id/answer": { path: "runs/nope/answer", body: {}, user: 404, admin: 404 },
  "POST runs/:id/approve": { path: "runs/nope/approve", body: {}, user: 404, admin: 404 },
  "POST runs/:id/reject": { path: "runs/nope/reject", body: {}, user: 404, admin: 404 },
  "POST runs/:id/checks": { path: "runs/nope/checks", body: {}, user: 404, admin: 404 },
  "POST runs/:id/checks/add": { path: "runs/nope/checks/add", body: {}, user: 404, admin: 404 },
  "GET runs/:id/events": { path: "runs/nope/events", user: 404, admin: 200 },
  "GET runs/:id/diff": { path: "runs/nope/diff", user: 404, admin: 404 },
  "GET runs/:id/evidence": { path: "runs/nope/evidence", user: 404, admin: 404 },
  "GET runs/:id/context": { path: "runs/nope/context", user: 404, admin: 404 },
  "GET runs/:id/test-times": { path: "runs/nope/test-times", user: 404, admin: 404 },
  "GET runs/:id/security-gate": { path: "runs/nope/security-gate", user: 404, admin: 404 },
  "GET runs/:id/security-report": { path: "runs/nope/security-report", user: 404, admin: 404 },
  "POST runs/:id/security-gate/accept": { path: "runs/nope/security-gate/accept", body: {}, user: 404, admin: 404 },
  "GET runs/:id/environments": { path: "runs/nope/environments", user: 404, admin: 404 },
  "GET runs/:id/transcript/:n": no("runs/nope/transcript/0", 404),
  "GET next": no("next", 200),
  "GET health": no("health", 200),
  "GET live": { path: "live", user: 200, admin: 200 },
  "GET identity/start": { path: "identity/start", user: 404, admin: 404 },
  "GET identity/callback": { path: "identity/callback", user: 404, admin: 404 },
  "POST identity/finish": { path: "identity/finish", body: {}, user: 404, admin: 404 },
  "POST forgot-password": { path: "forgot-password", body: { email: "nobody@example.invalid" }, user: 404, admin: 404 },
  "GET governor": no("governor", 200),
  "GET board": no("board", 200),
  "GET search": { path: "search?q=x", user: 200, admin: 200 },
  "GET since": no("since", 400),
  "GET feed": { path: "feed", user: 200, admin: 200 },
  "GET notices": { path: "notices", user: 403, admin: 200 },
  "GET your-turn": no("your-turn", 200),
  "POST your-turn/dismiss": no("your-turn/dismiss", 400, {}),
  "POST your-turn/restore": no("your-turn/restore", 200, {}),
  "GET your-turn/detail": { path: "your-turn/detail", user: 400, admin: 400 },
  "POST your-turn/act": { path: "your-turn/act", body: {}, user: 400, admin: 400 },
  "POST your-turn/change": { path: "your-turn/change", body: {}, user: 400, admin: 400 },
  "GET your-turn/mine": { path: "your-turn/mine", user: 200, admin: 200 },
  "GET clarity": no("clarity", 200),
  "GET credentials": { path: "credentials", user: 200, admin: 200 },
  "POST credentials": { path: "credentials", body: {}, user: 400, admin: 400 },
  "GET users": no("users", 200),
  "POST users": no("users", 400, {}),
  "GET users/limits": no("users/limits", 200),
  "PUT users/limits": no("users/limits", 200, {}),
  "PUT users/:id": no(`users/${UNKNOWN}`, 404, {}),
  "PUT users/:id/limits": no(`users/${UNKNOWN}/limits`, 404, {}),
  "POST users/:id/block": no(`users/${UNKNOWN}/block`, 404, {}),
  "POST users/:id/unblock": no(`users/${UNKNOWN}/unblock`, 404, {}),
  "POST users/:id/link": no(`users/${UNKNOWN}/link`, 404, {}),
  "POST users/:id/reset": no(`users/${UNKNOWN}/reset`, 404, {}),
  "POST users/:id/unlock": no(`users/${UNKNOWN}/unlock`, 404, {}),
  "GET users/:id/app-repos": no(`users/${UNKNOWN}/app-repos`, 404),
  "PUT users/:id/app-repos": no(`users/${UNKNOWN}/app-repos`, 404, { repos: [] }),
  "PUT users/:id/ai-account": no(`users/${UNKNOWN}/ai-account`, 404, { claude: null }),
  "GET admin/ai-accounts": no("admin/ai-accounts", 200),
  "POST admin/ai-accounts": no("admin/ai-accounts", 400, { name: "x", kind: "nope", secret: "" }),
  "DELETE admin/ai-accounts/:id": no(`admin/ai-accounts/${UNKNOWN}`, 404),
  "POST password": { path: "password", body: {}, user: 400, admin: 400 },
  "GET me/view": { path: "me/view", user: 200, admin: 200 },
  "PUT me/view": { path: "me/view", body: {}, user: 400, admin: 400 },
  "GET account/metrics-sharing": { path: "account/metrics-sharing", user: 200, admin: 200 },
  "PUT account/metrics-sharing": { path: "account/metrics-sharing", body: {}, user: 400, admin: 400 },
  "GET account/mail-notifications": { path: "account/mail-notifications", user: 200, admin: 200 },
  "PUT account/mail-notifications": { path: "account/mail-notifications", body: {}, user: 400, admin: 400 },
  "GET account/second-factor": { path: "account/second-factor", user: 200, admin: 200 },
  "POST account/second-factor": { path: "account/second-factor", body: {}, user: 200, admin: 200 },
  "POST account/second-factor/confirm": { path: "account/second-factor/confirm", body: {}, user: 400, admin: 400 },
  "POST account/second-factor/off": { path: "account/second-factor/off", body: {}, user: 400, admin: 400 },
  "POST account/second-factor/recovery-codes": { path: "account/second-factor/recovery-codes", body: {}, user: 409, admin: 409 },
  "PUT users/second-factor-required": no("users/second-factor-required", 400, {}),
  "DELETE users/:id/second-factor": no(`users/${UNKNOWN}/second-factor`, 404),
  "GET account/metrics-sharing/preview": { path: "account/metrics-sharing/preview", user: 200, admin: 200 },
  "DELETE users/:id": no(`users/${UNKNOWN}`, 404),
  "GET roles": no("roles", 200),
  "POST roles": no("roles", 400, {}),
  "PUT roles/:name": no("roles/nope", 404, { permissions: [] }),
  "DELETE roles/:name": no("roles/nope", 404),
  "PUT users/:id/grants": no(`users/${UNKNOWN}/grants`, 404, { grants: [] }),
  "GET users/jira-accounts": no("users/jira-accounts", 200),
  "PUT users/:id/jira-account": no(`users/${UNKNOWN}/jira-account`, 404, { accountId: null }),
  "GET users/linear-users": no("users/linear-users", 200),
  "PUT users/:id/linear-user": no(`users/${UNKNOWN}/linear-user`, 404, { linearUserId: null }),
  "GET users/platform-logins": no("users/platform-logins", 200),
  "PUT users/:id/platform-login": no(`users/${UNKNOWN}/platform-login`, 404, { login: null }),
  "GET service-accounts": no("service-accounts", 200),
  "POST service-accounts": no("service-accounts", 400, {}),
  "PUT service-accounts/:id": no(`service-accounts/${UNKNOWN}`, 404, {}),
  "POST service-accounts/:id/rotate": no(`service-accounts/${UNKNOWN}/rotate`, 404, {}),
  "POST service-accounts/:id/revoke": no(`service-accounts/${UNKNOWN}/revoke`, 404, {}),
  "GET skills/library": no("skills/library", 200),
  "GET skills/lifecycle": no("skills/lifecycle", 200),
  "POST skills/lifecycle": no("skills/lifecycle", 400, {}),
  "POST skills/lifecycle/allow-run": no("skills/lifecycle/allow-run", 400, {}),
  "GET audit": no("audit", 200),
  // the walk reads every answer as JSON; a good export is CSV and is covered in audit-api.test.ts
  "GET audit/export": no("audit/export?user=x", 400),
  "GET access-report": no("access-report", 200),
  "GET access-report/export": no("access-report/export?format=x", 400),
  // only a service account writes its own line: an admin person gets 403 too (#884)
  "POST audit/service-line": no("audit/service-line", 403, { event: "x", result: "ok" }),
  "DELETE credentials/:id": { path: `credentials/${UNKNOWN}`, user: 404, admin: 404 },
  "GET repos": { path: "repos", user: 200, admin: 200 },
  "GET repos/methods": { path: "repos/methods", user: 200, admin: 200 },
  "POST repos": { path: "repos", body: {}, user: 400, admin: 400 },
  "PUT repos/:id/auth": { path: `repos/${UNKNOWN}/auth`, body: {}, user: 400, admin: 400 },
  "POST repos/:id/move-to-github": no(`repos/${UNKNOWN}/move-to-github`, 404, {}),
  "POST repos/:id/publish-remote": no(`repos/${UNKNOWN}/publish-remote`, 404, {}),
  "POST repos/:id/test": { path: `repos/${UNKNOWN}/test`, body: {}, user: 404, admin: 404 },
  "GET repos/:id/ready": { path: `repos/${UNKNOWN}/ready`, user: 404, admin: 404 },
  "GET repos/:id/review-acceptance": { path: `repos/${UNKNOWN}/review-acceptance`, user: 404, admin: 404 },
  "PUT repos/:id/review-acceptance": { path: `repos/${UNKNOWN}/review-acceptance`, body: { drop: false }, user: 404, admin: 404 },
  "GET repos/:id/epics": { path: `repos/${UNKNOWN}/epics`, user: 404, admin: 404 },
  "GET repos/:id/epics/:issue": { path: `repos/${UNKNOWN}/epics/1`, user: 404, admin: 404 },
  "GET campaigns": { path: "campaigns", user: 200, admin: 200 },
  "POST product-signals/:owner/:name": { path: "product-signals/acme/app", body: {}, user: 401, admin: 401 },
  // SCIM (#1709): no session and no token here, so every call is the same 401
  "GET scim/v2/Users": { path: "scim/v2/Users", user: 401, admin: 401 },
  "POST scim/v2/Users": { path: "scim/v2/Users", body: {}, user: 401, admin: 401 },
  "GET scim/v2/Users/:id": { path: `scim/v2/Users/${UNKNOWN}`, user: 401, admin: 401 },
  "PUT scim/v2/Users/:id": { path: `scim/v2/Users/${UNKNOWN}`, body: {}, user: 401, admin: 401 },
  "PATCH scim/v2/Users/:id": { path: `scim/v2/Users/${UNKNOWN}`, body: {}, user: 401, admin: 401 },
  "DELETE scim/v2/Users/:id": { path: `scim/v2/Users/${UNKNOWN}`, user: 401, admin: 401 },
  "GET scim/v2/Groups": { path: "scim/v2/Groups", user: 401, admin: 401 },
  "POST scim/v2/Groups": { path: "scim/v2/Groups", body: {}, user: 401, admin: 401 },
  "GET scim/v2/Groups/:id": { path: `scim/v2/Groups/${UNKNOWN}`, user: 401, admin: 401 },
  "PUT scim/v2/Groups/:id": { path: `scim/v2/Groups/${UNKNOWN}`, body: {}, user: 401, admin: 401 },
  "PATCH scim/v2/Groups/:id": { path: `scim/v2/Groups/${UNKNOWN}`, body: {}, user: 401, admin: 401 },
  "DELETE scim/v2/Groups/:id": { path: `scim/v2/Groups/${UNKNOWN}`, user: 401, admin: 401 },
  "POST webhooks/:id": { path: `webhooks/${"0".repeat(24)}`, body: {}, user: 401, admin: 401 },
  "GET admin/webhooks": no("admin/webhooks", 200),
  "POST admin/webhooks": no("admin/webhooks", 400, {}),
  "DELETE admin/webhooks/:id": no(`admin/webhooks/${"0".repeat(24)}`, 404),
  "GET product-faults": { path: "product-faults?repo=acme/app", user: 200, admin: 200 },
  "GET product-faults/:id": { path: `product-faults/${"0".repeat(64)}`, user: 404, admin: 404 },
  "POST product-faults/:id/hotfix": { path: `product-faults/${"0".repeat(64)}/hotfix`, body: { action: "urgent" }, user: 404, admin: 404 },
  "POST campaigns": { path: "campaigns", body: {}, user: 400, admin: 400 },
  "GET campaigns/:id": { path: `campaigns/${UNKNOWN}`, user: 404, admin: 404 },
  "PATCH campaigns/:id": { path: `campaigns/${UNKNOWN}`, body: { title: "x" }, user: 404, admin: 404 },
  "DELETE campaigns/:id": { path: `campaigns/${UNKNOWN}`, user: 404, admin: 404 },
  "POST campaigns/:id/start": { path: `campaigns/${UNKNOWN}/start`, body: {}, user: 404, admin: 404 },
  "POST campaigns/:id/approve": { path: `campaigns/${UNKNOWN}/approve`, body: {}, user: 404, admin: 404 },
  "POST campaigns/:id/pause": { path: `campaigns/${UNKNOWN}/pause`, body: {}, user: 404, admin: 404 },
  "POST campaigns/:id/resume": { path: `campaigns/${UNKNOWN}/resume`, body: {}, user: 404, admin: 404 },
  "POST campaigns/:id/stop": { path: `campaigns/${UNKNOWN}/stop`, body: {}, user: 404, admin: 404 },
  "POST campaigns/:id/take-back": { path: `campaigns/${UNKNOWN}/take-back`, body: {}, user: 404, admin: 404 },
  "GET repos/:id/ci": { path: `repos/${UNKNOWN}/ci`, user: 404, admin: 404 },
  "GET repos/:id/environments": { path: `repos/${UNKNOWN}/environments`, user: 404, admin: 404 },
  "POST repos/:id/environments/:env/deploy": { path: `repos/${UNKNOWN}/environments/staging/deploy`, body: { ref: "develop" }, user: 404, admin: 404 },
  "POST repos/:id/environments/:env/rollback": { path: `repos/${UNKNOWN}/environments/staging/rollback`, body: { deploymentId: "00000000-0000-4000-8000-000000000000" }, user: 404, admin: 404 },
  "POST repos/:id/environments/:env/rollback/dismiss": { path: `repos/${UNKNOWN}/environments/staging/rollback/dismiss`, body: { deploymentId: "00000000-0000-4000-8000-000000000000" }, user: 404, admin: 404 },
  "GET repos/:id/deploys": { path: `repos/${UNKNOWN}/deploys`, user: 404, admin: 404 },
  "GET repos/:id/run-image": { path: `repos/${UNKNOWN}/run-image`, user: 404, admin: 404 },
  "PUT repos/:id/run-image": { path: `repos/${UNKNOWN}/run-image`, body: { image: null }, user: 404, admin: 404 },
  "GET repos/:id/safe-points": { path: `repos/${UNKNOWN}/safe-points`, user: 404, admin: 404 },
  "POST repos/:id/safe-points/restore": { path: `repos/${UNKNOWN}/safe-points/restore`, body: { commit: "a".repeat(40), dryRun: true }, user: 404, admin: 404 },
  "POST repos/:id/preview": { path: `repos/${UNKNOWN}/preview`, body: { version: "develop" }, user: 404, admin: 404 },
  "GET repos/:id/preview": { path: `repos/${UNKNOWN}/preview`, user: 404, admin: 404 },
  "DELETE repos/:id/preview": { path: `repos/${UNKNOWN}/preview`, user: 404, admin: 404 },
  "DELETE repos/:id": { path: `repos/${UNKNOWN}`, user: 404, admin: 404 },
  "GET help/conversations": { path: "help/conversations", user: 200, admin: 200 },
  // Ask Foundry is off by default: a question is refused before it is looked at
  "POST help/conversations": { path: "help/conversations", body: {}, user: 503, admin: 503 },
  "POST help/conversations/:id/messages": { path: `help/conversations/${UNKNOWN}/messages`, body: {}, user: 503, admin: 503 },
  "POST help/conversations/:id/retry": { path: `help/conversations/${UNKNOWN}/retry`, body: {}, user: 503, admin: 503 },
  "POST help/conversations/:id/cancel": { path: `help/conversations/${UNKNOWN}/cancel`, body: {}, user: 404, admin: 404 },
  "GET help/conversations/:id/handoffs": { path: `help/conversations/${UNKNOWN}/handoffs?message=${UNKNOWN}`, user: 404, admin: 404 },
  "POST help/conversations/:id/handoffs": { path: `help/conversations/${UNKNOWN}/handoffs`, body: {}, user: 404, admin: 404 },
  "POST help/conversations/:id/actions": { path: `help/conversations/${UNKNOWN}/actions`, body: {}, user: 503, admin: 503 },
  "POST help/conversations/:id/actions/confirm": { path: `help/conversations/${UNKNOWN}/actions/confirm`, body: {}, user: 503, admin: 503 },
  "POST help/conversations/:id/actions/cancel": { path: `help/conversations/${UNKNOWN}/actions/cancel`, body: { token: "x" }, user: 200, admin: 200 },
  "POST help/context": { path: "help/context", body: { page: "#/runs" }, user: 503, admin: 503 },
  "GET help/export": { path: "help/export", user: 200, admin: 200 },
  "GET help/usage": no("help/usage", 200),
  "GET help/conversations/:id": { path: `help/conversations/${UNKNOWN}`, user: 404, admin: 404 },
  "POST help/conversations/:id/complete": { path: `help/conversations/${UNKNOWN}/complete`, body: {}, user: 404, admin: 404 },
  "POST help/conversations/:id/feedback": { path: `help/conversations/${UNKNOWN}/feedback`, body: { message: UNKNOWN, vote: "helpful" }, user: 404, admin: 404 },
  "POST help/conversations/:id/archive": { path: `help/conversations/${UNKNOWN}/archive`, body: {}, user: 404, admin: 404 },
  "POST help/conversations/:id/restore": { path: `help/conversations/${UNKNOWN}/restore`, body: {}, user: 404, admin: 404 },
  "DELETE help/conversations/:id": { path: `help/conversations/${UNKNOWN}`, user: 404, admin: 404 },
  "GET changes": { path: "changes", user: 400, admin: 400 },
  "POST changes": { path: "changes", body: {}, user: 400, admin: 400 },
  "GET changes/:id": { path: `changes/${UNKNOWN}`, user: 404, admin: 404 },
  "GET changes/:id/pictures/:n": { path: `changes/${UNKNOWN}/pictures/1`, user: 404, admin: 404 },
  "POST changes/:id/answers": { path: `changes/${UNKNOWN}/answers`, body: {}, user: 404, admin: 404 },
  "PUT changes/:id/cards/:did": { path: `changes/${UNKNOWN}/cards/${UNKNOWN}`, body: {}, user: 404, admin: 404 },
  "POST changes/:id/build": { path: `changes/${UNKNOWN}/build`, body: {}, user: 404, admin: 404 },
  "POST changes/:id/later": { path: `changes/${UNKNOWN}/later`, body: {}, user: 404, admin: 404 },
  "POST changes/:id/retry": { path: `changes/${UNKNOWN}/retry`, body: {}, user: 404, admin: 404 },
  "GET refinement": { path: "refinement", user: 200, admin: 200 },
  "POST refinement": { path: "refinement", body: {}, user: 400, admin: 400 },
  "GET refinement/backlog": { path: "refinement/backlog", user: 400, admin: 400 },
  "GET refinement/:id": { path: `refinement/${UNKNOWN}`, user: 404, admin: 404 },
  "PUT refinement/:id": { path: `refinement/${UNKNOWN}`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/drop": { path: `refinement/${UNKNOWN}/drop`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/restore": { path: `refinement/${UNKNOWN}/restore`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/source/remove-build-label": { path: `refinement/${UNKNOWN}/source/remove-build-label`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/architect": { path: `refinement/${UNKNOWN}/architect`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/round": { path: `refinement/${UNKNOWN}/round`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/understand": { path: `refinement/${UNKNOWN}/understand`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/ask": { path: `refinement/${UNKNOWN}/ask`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/questions/:qid/answer": { path: `refinement/${UNKNOWN}/questions/${UNKNOWN}/answer`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/proposals/:pid/accept": { path: `refinement/${UNKNOWN}/proposals/${UNKNOWN}/accept`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/proposals/:pid/reject": { path: `refinement/${UNKNOWN}/proposals/${UNKNOWN}/reject`, body: {}, user: 404, admin: 404 },
  "PUT refinement/:id/map/:eid": { path: `refinement/${UNKNOWN}/map/${UNKNOWN}`, body: {}, user: 404, admin: 404 },
  "DELETE refinement/:id/map/:eid": { path: `refinement/${UNKNOWN}/map/${UNKNOWN}`, user: 404, admin: 404 },
  "POST refinement/:id/drafts": { path: `refinement/${UNKNOWN}/drafts`, body: {}, user: 404, admin: 404 },
  "PUT refinement/:id/drafts/:did": { path: `refinement/${UNKNOWN}/drafts/${UNKNOWN}`, body: {}, user: 404, admin: 404 },
  "DELETE refinement/:id/drafts/:did": { path: `refinement/${UNKNOWN}/drafts/${UNKNOWN}`, user: 404, admin: 404 },
  "POST refinement/:id/drafts/:did/suggest": { path: `refinement/${UNKNOWN}/drafts/${UNKNOWN}/suggest`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/drafts/:did/review": { path: `refinement/${UNKNOWN}/drafts/${UNKNOWN}/review`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/drafts/:did/split": { path: `refinement/${UNKNOWN}/drafts/${UNKNOWN}/split`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/drafts/:did/merge": { path: `refinement/${UNKNOWN}/drafts/${UNKNOWN}/merge`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/drafts/:did/criteria/:cid/move": { path: `refinement/${UNKNOWN}/drafts/${UNKNOWN}/criteria/${UNKNOWN}/move`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/drafts/:did/split/confirm":{ path: `refinement/${UNKNOWN}/drafts/${UNKNOWN}/split/confirm`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/drafts/:did/impact": { path: `refinement/${UNKNOWN}/drafts/${UNKNOWN}/impact`, body: {}, user: 404, admin: 404 },
  "PUT refinement/:id/drafts/:did/review-label": { path: `refinement/${UNKNOWN}/drafts/${UNKNOWN}/review-label`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/drafts/:did/move-to-notes": { path: `refinement/${UNKNOWN}/drafts/${UNKNOWN}/move-to-notes`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/drafts/:did/ready-check": { path: `refinement/${UNKNOWN}/drafts/${UNKNOWN}/ready-check`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/drafts/:did/ready/:item/accept": { path: `refinement/${UNKNOWN}/drafts/${UNKNOWN}/ready/value/accept`, body: {}, user: 404, admin: 404 },
  "DELETE refinement/:id/drafts/:did/ready/:item/accept": { path: `refinement/${UNKNOWN}/drafts/${UNKNOWN}/ready/value/accept`, user: 404, admin: 404 },
  "POST refinement/:id/drafts/:did/suggestions/:sid/accept": { path: `refinement/${UNKNOWN}/drafts/${UNKNOWN}/suggestions/${UNKNOWN}/accept`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/drafts/:did/suggestions/:sid/reject": { path: `refinement/${UNKNOWN}/drafts/${UNKNOWN}/suggestions/${UNKNOWN}/reject`, body: {}, user: 404, admin: 404 },
  "PUT refinement/:id/epic": { path: `refinement/${UNKNOWN}/epic`, body: {}, user: 404, admin: 404 },
  "POST refinement/:id/publish": { path: `refinement/${UNKNOWN}/publish`, body: {}, user: 404, admin: 404 },
  "GET refinement/:id/publish": { path: `refinement/${UNKNOWN}/publish`, user: 404, admin: 404 },
  "DELETE repos/:owner/:name": { path: "repos/nope/nope", user: 404, admin: 404 },
  "GET admin/repos": no("admin/repos", 200),
  "PUT admin/repos/:id/settings": no(`admin/repos/${UNKNOWN}/settings`, 404, { releaseRecipe: "", release_tag: "build-{date}.{n}" }),
  "GET admin/credentials": no("admin/credentials", 200),
  "GET admin/components": no("admin/components", 200),
  "GET admin/data/inventory": no("admin/data/inventory", 200),
  "GET admin/data/selection": no("admin/data/selection", 200),
  "PUT admin/data/selection": no("admin/data/selection", 400, { selection: { version: 2 } }),
  "GET admin/data/import": no("admin/data/import", 200),
  "POST admin/data/import-confirm": no("admin/data/import-confirm", 409),
  "GET admin/install": no("admin/install", 200),
  "POST admin/install/retire": no("admin/install/retire", 400),
  "POST admin/install/activate": no("admin/install/activate", 409),
  "POST admin/install/resume": no("admin/install/resume", 409),
  "GET admin/sonar": no("admin/sonar", 200),
  "PUT admin/sonar/token": no("admin/sonar/token", 400, { token: "" }),
  "DELETE admin/sonar/token": no("admin/sonar/token", 200),
  "POST admin/sonar/check": no("admin/sonar/check", 400),
  "GET admin/mail": no("admin/mail", 200),
  "PUT admin/mail/password": no("admin/mail/password", 400, { password: "" }),
  "DELETE admin/mail/password": no("admin/mail/password", 200),
  "GET admin/copilot": no("admin/copilot", 200),
  "PUT admin/copilot/token": no("admin/copilot/token", 400, { token: "" }),
  "DELETE admin/copilot/token": no("admin/copilot/token", 200),
  "GET admin/deploy": no("admin/deploy", 200),
  "PUT admin/deploy/token": no("admin/deploy/token", 400, { token: "" }),
  "DELETE admin/deploy/token": no("admin/deploy/token", 200),
  "POST admin/mail/test": no("admin/mail/test", 400),
  "GET admin/data/export-hold": no("admin/data/export-hold", 200),
  "POST admin/data/export-hold": no("admin/data/export-hold", 400, { waitMinutes: -1 }),
  "POST admin/data/export-release": no("admin/data/export-release", 400, {}),
  "PUT admin/repos/:id/ready": no(`admin/repos/${UNKNOWN}/ready`, 404, {}),
  "GET admin/repos/:id/budget": no(`admin/repos/${UNKNOWN}/budget`, 404),
  "PUT admin/repos/:id/budget": no(`admin/repos/${UNKNOWN}/budget`, 404, { dailyBudgetUsd: 5 }),
  "GET admin/repos/:id/standing-decisions": no(`admin/repos/${UNKNOWN}/standing-decisions`, 404),
  "PUT admin/repos/:id/standing-decisions": no(`admin/repos/${UNKNOWN}/standing-decisions`, 404, { rules: [] }),
  "PUT admin/repos/:id/workspace": no(`admin/repos/${UNKNOWN}/workspace`, 404, { workspace: null }),
  "POST admin/repos/:id/transfer": no(`admin/repos/${UNKNOWN}/transfer`, 400, {}),
  "GET admin/repos/:id/watchers": no(`admin/repos/${UNKNOWN}/watchers`, 404),
  "POST admin/repos/:id/watchers": no(`admin/repos/${UNKNOWN}/watchers`, 404, {}),
  "PUT admin/repos/:id/watchers/:wid": no(`admin/repos/${UNKNOWN}/watchers/x`, 404, {}),
  "DELETE admin/repos/:id/watchers/:wid": no(`admin/repos/${UNKNOWN}/watchers/x`, 404),
  "PUT admin/repos/:id/controller": no(`admin/repos/${UNKNOWN}/controller`, 404, { on: false }),
  "PUT admin/repos/:id/review-rules": no(`admin/repos/${UNKNOWN}/review-rules`, 404, { reviewRules: "x" }),
  "PUT admin/repos/:id/run-docker": no(`admin/repos/${UNKNOWN}/run-docker`, 404, { on: true }),
  "PUT admin/repos/:id/environments": no(`admin/repos/${UNKNOWN}/environments`, 404, { environments: null }),
  "GET admin/controller-suggestions": no("admin/controller-suggestions", 200),
  "POST admin/controller-suggestions/:id/preview": no(`admin/controller-suggestions/${UNKNOWN}/preview`, 404, {}),
  "POST admin/controller-suggestions/:id/approve": no(`admin/controller-suggestions/${UNKNOWN}/approve`, 404, { shown: "a".repeat(64) }),
  "POST admin/controller-suggestions/:id/dismiss": no(`admin/controller-suggestions/${UNKNOWN}/dismiss`, 404, {}),
  "GET admin/setting-backups": no("admin/setting-backups", 200),
  "POST admin/setting-backups/:id/undo": no(`admin/setting-backups/${UNKNOWN}/undo`, 404, {}),
  "POST admin/repos/:id/watchers/preview": no(`admin/repos/${UNKNOWN}/watchers/preview`, 404, {}),
  "POST admin/repos/:id/watchers/:wid/preview": no(`admin/repos/${UNKNOWN}/watchers/x/preview`, 404, {}),
  "POST admin/repos/:id/watchers/:wid/review": no(`admin/repos/${UNKNOWN}/watchers/x/review`, 404, {}),
  "POST admin/view-as": no("admin/view-as", 400, {}),
  "DELETE admin/view-as": no("admin/view-as", 200),
};

describe("the table", () => {
  it("has unique rule keys", () => {
    const keys = RULES.map(ruleKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("finds a rule only for the exact method and number of segments", () => {
    expect(findRule("GET", ["info"])?.path).toBe("info");
    expect(findRule("GET", ["info", "extra"])).toBeUndefined();
    // an e-mail or a name in the path is still the :id of an admin-only rule (#1515)
    expect(findRule("PUT", ["users", "ann@example.com", "ai-account"])).toMatchObject({ path: "users/:id/ai-account", user: "no" });
    expect(findRule("DELETE", ["admin", "ai-accounts", "Team Claude"])).toMatchObject({ path: "admin/ai-accounts/:id", user: "no" });
    expect(findRule("DELETE", ["repos", UNKNOWN, "preview"])?.path).toBe("repos/:id/preview");
    expect(findRule("DELETE", ["repos", "nope", "nope"])?.path).toBe("repos/:owner/:name");
    expect(findRule("PUT", ["users", "limits"])?.path).toBe("users/limits");
    expect(findRule("PUT", ["users", UNKNOWN, "ai-account"])?.path).toBe("users/:id/ai-account");
    expect(findRule("POST", ["admin", "repos", UNKNOWN, "watchers"])?.path).toBe("admin/repos/:id/watchers");
    expect(findRule("DELETE", ["admin", "repos", UNKNOWN, "watchers", "w"])?.path).toBe("admin/repos/:id/watchers/:wid");
    expect(findRule("POST", ["admin", "repos", UNKNOWN, "watchers", "x", "preview"])?.path).toBe("admin/repos/:id/watchers/:wid/preview");
    expect(findRule("POST", ["admin", "repos", UNKNOWN, "watchers", "x", "review"])?.path).toBe("admin/repos/:id/watchers/:wid/review");
    expect(findRule("GET", ["admin", "credentials"])?.path).toBe("admin/credentials");
    expect(findRule("POST", ["admin", "credentials"])).toBeUndefined();
    expect(findRule("GET", ["admin", "components"])?.path).toBe("admin/components");
    expect(findRule("POST", ["admin", "components"])).toBeUndefined();
    expect(findRule("POST", ["monitor", "mutes"])?.path).toBe("monitor/mutes");
    expect(findRule("DELETE", ["monitor", "mutes", "0000000000000000"])?.path).toBe("monitor/mutes/:id");
    expect(findRule("POST", ["monitor", "retry"])?.path).toBe("monitor/retry");
    expect(findRule("GET", ["monitor", "findings", "0000000000000000"])?.path).toBe("monitor/findings/:id");
    expect(findRule("POST", ["monitor", "story"])?.path).toBe("monitor/story");
    expect(findRule("POST", ["runs", "abc", "answer"])?.path).toBe("runs/:id/answer");
    expect(findRule("POST", ["refinement", "0000", "drafts", "0001", "review"])?.path).toBe("refinement/:id/drafts/:did/review");
    expect(findRule("POST", ["refinement", "0000", "drafts", "0001", "impact"])?.path).toBe("refinement/:id/drafts/:did/impact");
    expect(findRule("POST", ["refinement", "0000", "drafts", "0001", "split"])?.path).toBe("refinement/:id/drafts/:did/split");
    expect(findRule("POST", ["refinement", "0000", "drafts", "0001", "criteria", "0002", "move"])?.path).toBe("refinement/:id/drafts/:did/criteria/:cid/move");
    expect(findRule("POST", ["refinement", "0000", "drafts", "0001", "merge"])?.path).toBe("refinement/:id/drafts/:did/merge");
    expect(findRule("POST", ["refinement", "0000", "drafts", "0001", "split", "confirm"])?.path).toBe("refinement/:id/drafts/:did/split/confirm");
    expect(findRule("POST", ["refinement", "0000", "drafts", "0001", "move-to-notes"])?.path).toBe("refinement/:id/drafts/:did/move-to-notes");
    expect(findRule("PUT", ["refinement", "0000", "drafts", "0001", "review-label"])?.path).toBe("refinement/:id/drafts/:did/review-label");
    expect(findRule("POST", ["refinement", "0000", "drafts", "0001", "ready-check"])?.path).toBe("refinement/:id/drafts/:did/ready-check");
    expect(findRule("POST", ["refinement", "0000", "drafts", "0001", "ready", "value", "accept"])?.path).toBe("refinement/:id/drafts/:did/ready/:item/accept");
    expect(findRule("DELETE", ["refinement", "0000", "drafts", "0001", "ready", "value", "accept"])?.path).toBe("refinement/:id/drafts/:did/ready/:item/accept");
    expect(findRule("POST", ["flows"])).toBeUndefined();
    expect(findRule("GET", [])).toBeUndefined();
    expect(findRule("GET", ["runs", "a", "b"])).toBeUndefined();
    expect(findRule("GET", ["runs", "a", "diff"])?.path).toBe("runs/:id/diff");
    expect(findRule("DELETE", ["repos", "a", "b"])?.path).toBe("repos/:owner/:name");
    expect(findRule("DELETE", ["repos", "a"])?.path).toBe("repos/:id");
    expect(findRule("GET", ["repos", "methods"])?.path).toBe("repos/methods");
    expect(findRule("PUT", ["repos", "a", "auth"])?.path).toBe("repos/:id/auth");
    expect(findRule("POST", ["repos", "a", "test"])?.path).toBe("repos/:id/test");
    expect(findRule("GET", ["repos", "a", "ready"])?.path).toBe("repos/:id/ready");
    expect(findRule("PATCH", ["campaigns", "a"])?.path).toBe("campaigns/:id");
    expect(findRule("GET", ["campaigns"])?.path).toBe("campaigns");
    expect(findRule("POST", ["campaigns", "a", "start"])?.path).toBe("campaigns/:id/start");
    expect(findRule("POST", ["campaigns", "a", "approve"])?.path).toBe("campaigns/:id/approve");
    const hotfix = findRule("POST", ["product-faults", "a", "hotfix"]);
    expect(hotfix?.path).toBe("product-faults/:id/hotfix");
    expect(hotfix?.permission).toBe("approve");
    expect(hotfix?.scope).toBe("fault");
    for (const a of ["pause", "resume", "stop", "take-back"]) expect(findRule("POST", ["campaigns", "a", a])?.path).toBe(`campaigns/:id/${a}`);
    expect(findRule("GET", ["repos", "a", "epics"])?.path).toBe("repos/:id/epics");
    expect(findRule("GET", ["repos", "a", "epics", "1"])?.path).toBe("repos/:id/epics/:issue");
    expect(findRule("GET", ["repos", "a", "ci"])?.path).toBe("repos/:id/ci");
    expect(findRule("GET", ["repos", "a", "safe-points"])?.path).toBe("repos/:id/safe-points");
    expect(findRule("POST", ["repos", "a", "safe-points", "restore"])?.path).toBe("repos/:id/safe-points/restore");
    expect(findRule("PUT", ["admin", "repos", "a", "ready"])?.path).toBe("admin/repos/:id/ready");
    expect(findRule("GET", ["admin", "repos"])?.path).toBe("admin/repos");
    expect(findRule("PUT", ["admin", "repos", "a", "settings"])?.path).toBe("admin/repos/:id/settings");
    expect(findRule("GET", ["admin"])).toBeUndefined();
    expect(findRule("GET", ["audit"])?.path).toBe("audit");
    expect(findRule("GET", ["audit", "export"])?.path).toBe("audit/export");
    expect(findRule("GET", ["audit", "export", "x"])).toBeUndefined();
    expect(findRule("POST", ["audit"])).toBeUndefined();
    expect(findRule("GET", ["access-report"])?.path).toBe("access-report");
    expect(findRule("GET", ["access-report", "export"])?.path).toBe("access-report/export");
    expect(findRule("GET", ["access-report", "export", "x"])).toBeUndefined();
    expect(findRule("POST", ["access-report"])).toBeUndefined();
    // no service account can hold the report, also when its stored scope names it
    for (const p of [["access-report"], ["access-report", "export"]]) {
      const rule = findRule("GET", p)!;
      expect(neverGranted(rule.path)).toBe(true);
      expect(serviceAllows({ scope: [`GET ${rule.path}`, "class:secret"] }, rule)).toBe(false);
    }
    // the directory's routes (#1709) are in the table and no service account can hold them
    expect(findRule("PATCH", ["scim", "v2", "Users", "x"])?.path).toBe("scim/v2/Users/:id");
    expect(neverGranted("scim/v2/Users")).toBe(true);
    expect(findRule("GET", ["refinement", "backlog"])?.path).toBe("refinement/backlog");
    expect(findRule("GET", ["changes"])?.path).toBe("changes");
    expect(findRule("GET", ["changes", "a"])?.path).toBe("changes/:id");
    expect(findRule("GET", ["changes", "a", "pictures", "1"])?.path).toBe("changes/:id/pictures/:n");
    expect(findRule("POST", ["changes", "a", "answers"])?.path).toBe("changes/:id/answers");
    expect(findRule("PUT", ["changes", "a", "cards", "b"])?.path).toBe("changes/:id/cards/:did");
    expect(findRule("POST", ["changes", "a", "build"])?.path).toBe("changes/:id/build");
    expect(findRule("POST", ["changes", "a", "later"])?.path).toBe("changes/:id/later");
    expect(findRule("POST", ["changes", "a", "retry"])?.path).toBe("changes/:id/retry");
    expect(findRule("POST", ["refinement", "a", "drop"])?.path).toBe("refinement/:id/drop");
    expect(findRule("POST", ["refinement", "a", "source", "remove-build-label"])?.path).toBe("refinement/:id/source/remove-build-label");
    expect(findRule("POST", ["refinement", "a", "architect"])?.path).toBe("refinement/:id/architect");
    expect(findRule("POST", ["refinement", "a", "round"])?.path).toBe("refinement/:id/round");
    expect(findRule("POST", ["refinement", "a", "understand"])?.path).toBe("refinement/:id/understand");
    expect(findRule("POST", ["refinement", "a", "ask"])?.path).toBe("refinement/:id/ask");
    expect(findRule("PUT", ["refinement", "a", "map", "b"])?.path).toBe("refinement/:id/map/:eid");
    expect(findRule("POST", ["refinement", "a", "drafts"])?.path).toBe("refinement/:id/drafts");
    expect(findRule("PUT", ["refinement", "a", "drafts", "b"])?.path).toBe("refinement/:id/drafts/:did");
    expect(findRule("DELETE", ["refinement", "a", "drafts", "b"])?.path).toBe("refinement/:id/drafts/:did");
    expect(findRule("PUT", ["refinement", "a", "epic"])?.path).toBe("refinement/:id/epic");
    expect(findRule("GET", ["refinement", "a", "publish"])?.path).toBe("refinement/:id/publish");
    expect(findRule("POST", ["refinement", "a", "publish"])?.path).toBe("refinement/:id/publish");
    expect(findRule("POST", ["refinement", "a", "proposals", "b", "accept"])?.path).toBe("refinement/:id/proposals/:pid/accept");
  });

  it("has an example for every rule and a rule for every example", () => {
    expect(Object.keys(EXAMPLES).sort()).toEqual(RULES.map(ruleKey).sort());
  });

  it("gives every rule a scope that fits it (#817)", () => {
    const scopes = ["admin", "run", "repo", "repo-name", "session", "list", "none", "fault"];
    for (const r of RULES) {
      expect(scopes, ruleKey(r)).toContain(r.scope);
      expect(r.user === "no", ruleKey(r)).toBe(r.scope === "admin");
      if (r.user === "own") expect(r.scope, ruleKey(r)).toBe("run");
      if (r.path.startsWith("refinement/:id") || r.path.startsWith("changes/:id")) expect(r.scope, ruleKey(r)).toBe("session");
      if (r.user === "yes" && r.path.startsWith("repos/:id")) expect(r.scope, ruleKey(r)).toBe("repo");
    }
  });

  it("never leaves a run, repository or watcher route without scoping", () => {
    const groups = new Set(["runs", "run-owners", "run-filters", "queue", "outcomes", "search", "repos", "refinement", "watchers", "next", "board", "your-turn", "stats"]);
    const exempt = new Set(["GET repos/methods"]);
    for (const r of RULES) {
      if (exempt.has(ruleKey(r))) continue;
      if (groups.has(r.path.split("/")[0]!) || r.path.startsWith("admin/repos")) expect(r.scope, ruleKey(r)).not.toBe("none");
    }
  });

  it("names every route group of the source in a rule (or session, setup and set-password)", () => {
    const dir = resolve("src/server");
    const groups = new Set<string>();
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
      for (const m of readFileSync(join(dir, f), "utf8").matchAll(/seg\[0\]\s*(?:===|!==)\s*"([^"]+)"/g)) groups.add(m[1]!);
    }
    expect(groups.size).toBeGreaterThan(10);
    const known = new Set([...RULES.map((r) => r.path.split("/")[0]!), "session", "setup", "set-password", "ready"]);
    expect([...groups].filter((g) => !known.has(g))).toEqual([]);
  });
});

describe("the guide", () => {
  it("contains the generated table", () => {
    expect(readFileSync("docs/USER_GUIDE.md", "utf8")).toContain(permissionTable());
  });
});

describe("the walk", () => {
  it("answers every rule as the table says, to both roles", async () => {
    for (const rule of RULES) {
      const key = ruleKey(rule);
      const ex = EXAMPLES[key]!;
      const url = `/api/${ex.path}`;
      const ask = async (who: TestSession) => {
        if (rule.path.endsWith("/events")) return streamStatus(who, url).then((r) => ({ status: r.status, text: r.text, error: () => (r.text ? (JSON.parse(r.text) as { error?: string }).error : undefined) }));
        const r = await call(who, rule.method, url, ex.body);
        return { status: r.status, text: r.text, error: r.error };
      };
      const u = await ask(ann);
      expect(u.status, `user ${key}`).toBe(ex.user);
      if (rule.user === "no") expect(JSON.parse(u.text), `user ${key}`).toEqual({ error: "not allowed for your role" });
      const a = await ask(admin);
      expect(a.status, `admin ${key}`).toBe(ex.admin);
      if (a.text) {
        expect(a.error(), `admin ${key}`).not.toBe("not allowed for your role");
        expect(a.error(), `admin ${key}`).not.toBe("not found");
      }
    }
    expect(kc.items()).toEqual({});
  });

  it("answers 404 to a call without a rule, for both roles", async () => {
    for (const who of [ann, admin]) {
      for (const path of ["/api/nope", "/api/info/extra"]) {
        const r = await call(who, "GET", path);
        expect(r.status).toBe(404);
        expect(r.json()).toEqual({ error: "not found" });
      }
    }
    expect((await call(admin, "POST", "/api/flows", {})).status).toBe(404);
    expect((await call(admin, "GET", "/api/blocks/x")).status).toBe(404);
  });

  it("answers the liveness check without a session, with nothing but ok", async () => {
    const r = await fetch(base + "/api/live");
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('{"ok":true}');
    expect((await fetch(base + "/api/live", { method: "POST" })).status).not.toBe(200);
  });

  it("checks the CSRF token before the role", async () => {
    const r = await fetch(base + "/api/config", { method: "PUT", headers: { cookie: ann.cookie, "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: "bad CSRF token" });
  });

  it("describes the settings and the start-up settings to an admin", async () => {
    const r = await call(admin, "GET", "/api/settings");
    expect(r.status).toBe(200);
    const body = r.json() as { settings: { key: string }[]; startup: { key: string; value: string | number }[] };
    expect(body.settings.some((s) => s.key === "isolate_agents")).toBe(true);
    const startup = Object.fromEntries(body.startup.map((s) => [s.key, s.value]));
    expect(startup.repo).toBe(repo);
    expect(startup.FACTORY_CLAUDE_BIN).toBe(resolve("tests/fixtures/fake-claude.mjs"));
    expect(startup.port).toBe(Number(new URL(base).port));
  });

  it("does not send the value of a variable named in step_env", async () => {
    const hidden = randomBytes(12).toString("hex");
    process.env.SETTINGS_492_PROBE = hidden;
    const first = (await call(admin, "GET", "/api/config")).json() as { step_env: { pass: string[] } };
    try {
      const put = await call(admin, "PUT", "/api/config", { ...first, step_env: { ...first.step_env, pass: ["SETTINGS_492_PROBE"] } });
      expect(put.status).toBe(200);
      expect(((await call(admin, "GET", "/api/config")).json() as { step_env: { pass: string[] } }).step_env.pass).toContain("SETTINGS_492_PROBE");
      expect((await call(admin, "GET", "/api/settings")).text).not.toContain(hidden);
    } finally {
      await call(admin, "PUT", "/api/config", first);
      delete process.env.SETTINGS_492_PROBE;
    }
  });

  it("lets only an admin change policy.enforce, and reset it", async () => {
    type Cfg = { policy: { enforce: string[] } };
    const first = (await call(admin, "GET", "/api/config")).json() as Cfg;
    try {
      const put = await call(admin, "PUT", "/api/config", { ...first, policy: { ...first.policy, enforce: ["path-forbidden"] } });
      expect(put.status).toBe(200);
      expect(((await call(admin, "GET", "/api/config")).json() as Cfg).policy.enforce).toEqual(["path-forbidden"]);
      const bad = await call(admin, "PUT", "/api/config", { ...first, policy: { ...first.policy, enforce: ["nope"] } });
      expect(bad.status).toBe(400);
      expect((bad.json() as { issues: { path: string }[] }).issues.map((i) => i.path)).toContain("policy.enforce.0");
      expect((await call(ann, "PUT", "/api/config", { ...first, policy: { ...first.policy, enforce: ["secret-detected"] } })).status).toBe(403);
      expect((await call(admin, "POST", "/api/settings/reset", { key: "policy.enforce" })).status).toBe(200);
      expect(((await call(admin, "GET", "/api/config")).json() as Cfg).policy.enforce).toEqual([]);
    } finally {
      await call(admin, "PUT", "/api/config", first);
    }
  });

  it("gives a user an empty list of credentials", async () => {
    const r = await call(cy, "GET", "/api/credentials");
    expect(r.status).toBe(200);
    expect(r.json()).toEqual([]);
  });
});

describe("own runs", () => {
  let foreign: string;
  let noOwner: string;
  let broken: string;
  beforeAll(async () => {
    foreign = await waitingRun(admin);
    noOwner = "noowner-run";
    mkdirSync(join(runsDir, noOwner));
    const { owner: _o, ...rest } = runJson(foreign);
    writeFileSync(join(runsDir, noOwner, "run.json"), JSON.stringify({ ...rest, runId: noOwner, runDir: join(runsDir, noOwner) }));
    broken = "broken-run";
    mkdirSync(join(runsDir, broken));
    writeFileSync(join(runsDir, broken, "run.json"), "{ not json");
  });

  const OWN: Record<string, number> = {
    "GET runs/:id": 200,
    "POST runs/:id/cancel": 200,
    "POST runs/:id/not-now": 409,
    "POST runs/:id/archive": 409,
    "POST runs/:id/unarchive": 409,
    "POST runs/:id/resume": 202,
    "POST runs/:id/answer": 400,
    "POST runs/:id/approve": 202,
    "POST runs/:id/reject": 202,
    "POST runs/:id/checks": 400,
    "POST runs/:id/checks/add": 400,
    "GET runs/:id/events": 200,
    "GET runs/:id/diff": 200,
    "GET runs/:id/evidence": 200,
    "GET runs/:id/context": 200,
    "GET runs/:id/test-times": 200,
    "GET runs/:id/security-gate": 200,
    "GET runs/:id/security-report": 200,
    "POST runs/:id/security-gate/accept": 400,
    "GET runs/:id/environments": 200,
  };
  const own = RULES.filter((r) => r.user === "own");

  it("covers every own rule", () => {
    expect(Object.keys(OWN).sort()).toEqual(own.map(ruleKey).sort());
  });

  const pathFor = (rule: (typeof own)[number], id: string) => `/api/${rule.path.replace(":id", id).replace(":n", "0")}`;
  const send = (who: TestSession, rule: (typeof own)[number], id: string) =>
    rule.path.endsWith("/events")
      ? streamStatus(who, pathFor(rule, id)).then((r) => ({ status: r.status, text: r.text }))
      : call(who, rule.method, pathFor(rule, id), rule.method === "POST" ? {} : undefined);

  it.each(own.map((r) => [ruleKey(r), r] as const))("%s: the owner may, nobody else", async (key, rule) => {
    const mine = await waitingRun(ann);
    const r = await send(ann, rule, mine);
    expect(r.status).toBe(OWN[key]);
    for (const id of [foreign, "unknown-run", noOwner, broken]) {
      const x = await send(ann, rule, id);
      expect(x.status, `${key} ${id}`).toBe(404);
      expect(JSON.parse(x.text), `${key} ${id}`).toEqual({ error: "run not found" });
    }
    await ctx.scheduler.idle();
  });

  it("an admin may use every call on any run", async () => {
    expect((await call(admin, "GET", `/api/runs/${runJson(noOwner).runId}`)).status).toBe(200);
  });

  it("keeps the marks of the checks of a waiting run, and shows them to its owner without who set them", async () => {
    const mine = await waitingRun(ann);
    const file = join(runsDir, mine, "run.json");
    const checks = [1, 2].map((n) => ({ id: `plan-${n}`, try: `try ${n}`, expect: `expect ${n}`, source: "plan" }));
    writeFileSync(file, JSON.stringify({ ...runJson(mine), checks }, null, 2));
    const path = `/api/runs/${mine}/checks`;
    const first = (await call(ann, "GET", `/api/runs/${mine}`)).json() as { checks: unknown[]; checksRev: string; checkMarks?: unknown };
    expect(first.checks).toEqual(checks);
    expect(first.checkMarks).toBeUndefined();

    const ok = await call(ann, "POST", path, { check: "plan-1", mark: "works" });
    expect(ok.status).toBe(200);
    expect((ok.json() as { checkMarks: Record<string, { mark: string }> }).checkMarks["plan-1"]!.mark).toBe("works");
    const seen = (await call(ann, "GET", `/api/runs/${mine}`)).json() as { checkMarks: Record<string, Record<string, string>> };
    expect(Object.keys(seen.checkMarks["plan-1"]!).sort()).toEqual(["at", "mark"]);
    expect(runJson(mine).checkMarks["plan-1"].by).toBe(ann.user.id);

    expect((await call(ann, "POST", path, { check: "plan-1", mark: "nope" })).status).toBe(400);
    expect((await call(ann, "POST", path, { check: "plan-9", mark: "works" })).status).toBe(400);
    // a request made against an older set of checks is refused
    expect((await call(ann, "POST", path, { check: "plan-2", mark: "works", rev: "old" })).status).toBe(409);
    expect((await call(ann, "POST", path, { check: "plan-2", mark: "not-quite", rev: first.checksRev })).status).toBe(200);
    expect((await call(ann, "POST", path, { check: "plan-1", mark: null })).status).toBe(200);
    expect(Object.keys(runJson(mine).checkMarks)).toEqual(["plan-2"]);

    // the administrator's page gets the revision too, and a stale one is refused like a user's
    const adminSeen = (await call(admin, "GET", `/api/runs/${mine}`)).json() as { checksRev: string };
    expect(adminSeen.checksRev).toBe(first.checksRev);
    expect((await call(admin, "POST", path, { check: "plan-1", mark: "works", rev: "stale" })).status).toBe(409);
    expect((await call(admin, "POST", path, { check: "plan-1", mark: "works", rev: adminSeen.checksRev })).status).toBe(200);
    expect((await call(ann, "POST", path, { check: "plan-1", mark: null })).status).toBe(200);

    expect((await call(ann, "POST", `/api/runs/${mine}/approve`, {})).status).toBe(202);
    await ctx.scheduler.idle();
    expect((await call(ann, "POST", path, { check: "plan-1", mark: "works" })).status).toBe(409);
  });

  it("adds a check of the person's own, keeps it with what worked when the change is sent back", async () => {
    const mine = await waitingRun(ann);
    const file = join(runsDir, mine, "run.json");
    const plan = [{ id: "plan-1", try: "try 1", expect: "expect 1", source: "plan" }];
    writeFileSync(file, JSON.stringify({ ...runJson(mine), checks: plan }, null, 2));
    const add = `/api/runs/${mine}/checks/add`;
    const rev = ((await call(ann, "GET", `/api/runs/${mine}`)).json() as { checksRev: string }).checksRev;

    expect((await call(ann, "POST", add, { try: "", expect: "x" })).status).toBe(400);
    expect((await call(ann, "POST", add, { try: "x" })).status).toBe(400);
    expect((await call(ann, "POST", add, { try: "x", expect: "y", rev: "old" })).status).toBe(409);
    const ok = await call(ann, "POST", add, { try: "open  the\npage", expect: "it loads", rev });
    expect(ok.status).toBe(200);
    const body = ok.json() as { id: string; checks: Record<string, unknown>[]; checksRev: string; checkMarks: object };
    expect(body.id).toBe("person-1");
    expect(body.checks[1]).toEqual({ id: "person-1", try: "open the page", expect: "it loads", source: "person" });
    expect(JSON.stringify(body)).not.toContain(ann.user.id);
    expect(runJson(mine).checks[1]).toMatchObject({ id: "person-1", source: "person", by: ann.user.id });
    const seen = (await call(ann, "GET", `/api/runs/${mine}`)).json() as { checks: Record<string, unknown>[] };
    expect(seen.checks[1]).toEqual(body.checks[1]);
    for (let n = 2; n <= 4; n++) expect((await call(ann, "POST", add, { try: `t${n}`, expect: `e${n}` })).status).toBe(200);
    expect((await call(ann, "POST", add, { try: "t5", expect: "e5" })).status).toBe(409);

    // an added check is marked like a plan check, and what worked comes back unmarked after a send-back
    expect((await call(ann, "POST", `/api/runs/${mine}/checks`, { check: "person-1", mark: "works" })).status).toBe(200);
    const note = "Not quite — Try: try 1 — Expect: expect 1 — What I saw: nothing";
    expect((await call(ann, "POST", `/api/runs/${mine}/reject`, { note })).status).toBe(202);
    await ctx.scheduler.idle();
    const after = runJson(mine);
    expect(after.checks.map((c: { id: string }) => c.id)).toEqual(["plan-1", "person-1", "person-2", "person-3", "person-4"]);
    expect(after.checks[1].worked).toEqual(expect.any(String));
    expect(after.checks[0].worked).toBeUndefined();
    expect(after.checkMarks).toBeUndefined();
    expect(after.history.map((h: { output: string }) => h.output).join("\n")).toContain(`rejected by ui: ${note}`);
    // the run no longer waits
    expect((await call(ann, "POST", add, { try: "late", expect: "late" })).status).toBe(409);
  });

  it("lets the user answer a run with a note, and the note reaches the run", async () => {
    const mine = await waitingRun(ann);
    const r = await call(ann, "POST", `/api/runs/${mine}/approve`, { note: "yes, use B" });
    expect(r.status).toBe(202);
    await ctx.scheduler.idle();
    expect(runJson(mine).history.map((h: { output: string }) => h.output).join("\n")).toContain("approved by ui: yes, use B");
  });
});

describe("starting a run as a user", () => {
  const folderConfig = join(repo ?? "", ".claude-factory", "config.yaml");
  const start = (who: TestSession, body: unknown) => call(who, "POST", "/api/runs", body);
  const saveFlow = async (name: string, yaml: string) => expect((await call(admin, "PUT", `/api/flows/${name}`, { yaml, scope: "repo" })).status).toBe(200);
  const confFile = () => join(repo, ".claude-factory", "config.yaml");

  beforeAll(async () => {
    await saveFlow("withrepo", QUICK("withrepo", "vars:\n  github_repo: owner/repo\n", "empty", ["github_repo"]));
    await saveFlow("plain", QUICK("plain"));
    await saveFlow("wt", QUICK("wt", 'vars:\n  github_repo: ""\n', "worktree", ["github_repo"]));
    expect(folderConfig).toContain("config.yaml");
  });

  it("refuses what only an admin may do", async () => {
    const yaml = await start(ann, { yaml: QUICK("x"), task: "t" });
    expect(yaml.status).toBe(403);
    expect(yaml.error()).toBe("only an admin can run a flow that is not saved");
    const folder = await start(ann, { flow: "plain", repo: tmp });
    expect(folder.status).toBe(403);
    expect(folder.error()).toBe("only an admin can choose the folder");
  });

  it("refuses yaml and repo before looking at other bad input", async () => {
    const bad = { "bad.key": "x" };
    expect((await start(ann, { yaml: QUICK("x"), vars: bad, task: 5 })).status).toBe(403);
    expect((await start(ann, { repo: tmp, vars: bad, task: 5 })).status).toBe(403);
    expect((await start(ann, { flow: "plain", vars: bad })).status).toBe(400);
  });

  it("refuses a path with 400 and an unknown flow with 404", async () => {
    const file = join(tmp, "x.yaml");
    writeFileSync(file, QUICK("x"));
    expect((await start(ann, { flow: file })).status).toBe(400);
    expect((await start(ann, { flow: "../x" })).status).toBe(400);
    expect((await start(ann, { flow: "nothing-like-it" })).status).toBe(404);
  });

  it("accepts a flow default that is one of the user's repositories", async () => {
    await saveFlow("owned", QUICK("owned", "vars:\n  github_repo: acme/app\n"));
    expect((await start(ann, { flow: "owned" })).status).toBe(201);
    expect((await start(bob, { flow: "owned" })).status).toBe(403);
  });

  it("wants one of the user's repositories in github_repo", async () => {
    const set = 'set the var "github_repo" to one of your repositories';
    for (const body of [{ flow: "withrepo" }, { flow: "withrepo", vars: { github_repo: "" } }]) {
      const r = await start(ann, body);
      expect([r.status, r.error()]).toEqual([403, set]);
    }
    for (const gh of ["nobody/none", "other/thing", "OWNER/REPO"]) {
      const r = await start(ann, { flow: "withrepo", vars: { github_repo: gh } });
      expect(r.status, gh).toBe(403);
    }
    expect((await start(ann, { flow: "withrepo", vars: { github_repo: "nobody/none" } })).error()).toBe('"nobody/none" is not one of your repositories');
  });

  it("starts with the repository in another case, saves the owner and the source", async () => {
    const r = await start(ann, { flow: "withrepo", task: "t", vars: { github_repo: "ACME/App" } });
    expect(r.status).toBe(201);
    const { runId } = r.json() as { runId: string };
    await ctx.scheduler.wait(runId);
    const run = runJson(runId);
    expect(run).toMatchObject({ owner: ann.user.id, source: "ui", vars: { github_repo: "ACME/App" } });
  });

  it("a user's run of an empty flow does not read the folder's variables", async () => {
    mkdirSync(join(repo, ".claude-factory"), { recursive: true });
    writeFileSync(confFile(), "vars:\n  test_cmd: 'true'\n");
    try {
      const r = await start(ann, { flow: "plain", task: "t" });
      expect(r.status).toBe(201);
      const { runId } = r.json() as { runId: string };
      await ctx.scheduler.wait(runId);
      const run = runJson(runId);
      expect(run.repo).toBe(repo);
      expect(run.owner).toBe(ann.user.id);
      expect(run.vars.test_cmd).toBeUndefined();

      writeFileSync(confFile(), "vars:\n  github_repo: other/repo\n");
      expect((await start(ann, { flow: "plain" })).status).toBe(201);
      expect((await start(ann, { flow: "wt", vars: { github_repo: "acme/app" } })).status).toBe(403);
    } finally {
      rmSync(confFile(), { force: true });
    }
  });

  it("checks every flow of the user's list in the same way", async () => {
    const list = (await call(ann, "GET", "/api/flows")).json() as { name: string; fields: { name: string }[] }[];
    expect(list.map((f) => f.name)).toEqual(expect.arrayContaining(["walk", "plain", "withrepo"]));
    for (const { name, fields } of list) {
      const r = await start(ann, { flow: name, vars: { github_repo: "nobody/none" } });
      const message = fields.some((f) => f.name === "github_repo") ? '"nobody/none" is not one of your repositories' : 'you cannot set the var "github_repo"';
      expect([name, r.status, r.error()]).toEqual([name, 403, message]);
    }
    expect((await start(ann, { flow: "unlisted-name", vars: { github_repo: "nobody/none" } })).status).toBe(404);
  });

  it("lets an admin start an inline flow in a folder of their choice", async () => {
    const r = await start(admin, { yaml: QUICK("inline", "", "inplace"), repo: tmp, task: "t" });
    expect(r.status).toBe(201);
    const { runId } = r.json() as { runId: string };
    await ctx.scheduler.wait(runId);
    expect(runJson(runId)).toMatchObject({ owner: admin.user.id, repo: tmp, source: "ui" });
  });
});

describe("starting a run like a user, as an admin", () => {
  const start = (who: TestSession, body: unknown) => call(who, "POST", "/api/runs", body);
  const saveFlow = async (name: string, yaml: string) => expect((await call(admin, "PUT", `/api/flows/${name}`, { yaml, scope: "repo" })).status).toBe(200);

  beforeAll(async () => {
    await saveFlow("lu-plain", QUICK("lu-plain"));
    await saveFlow("lu-withrepo", QUICK("lu-withrepo", "vars:\n  github_repo: owner/repo\n", "empty", ["github_repo"]));
    await saveFlow("lu-private", PRIVATE("lu-private"));
  });

  it("gives an admin the user's list with published=1", async () => {
    const mine = await call(admin, "GET", "/api/flows?published=1");
    expect(mine.status).toBe(200);
    const list = mine.json() as { name: string }[];
    for (const f of list) expect(Object.keys(f).sort()).toEqual(["description", "fields", "name", "title", "usesTask", "version"]);
    expect(list.map((f) => f.name)).toContain("walk");
    expect(list).toEqual((await call(ann, "GET", "/api/flows")).json());
    expect((await call(ann, "GET", "/api/flows?published=1")).json()).toEqual((await call(ann, "GET", "/api/flows")).json());
    for (const v of ["0", "true"]) {
      const all = (await call(admin, "GET", `/api/flows?published=${v}`)).json() as { path?: string; scope?: string }[];
      expect(all.length).toBeGreaterThan(0);
      for (const f of all) expect(f).toHaveProperty("path");
    }
  });

  it("refuses yaml and a folder", async () => {
    const y = await start(admin, { yaml: QUICK("x"), likeUser: true });
    expect([y.status, y.error()]).toEqual([403, "only an admin can run a flow that is not saved"]);
    const r = await start(admin, { flow: "lu-plain", repo: tmp, likeUser: true });
    expect([r.status, r.error()]).toEqual([403, "only an admin can choose the folder"]);
  });

  it("finds published flows only", async () => {
    const r = await start(admin, { flow: "lu-private", likeUser: true });
    expect([r.status, r.error()]).toEqual([404, "flow not found"]);
    expect((await start(admin, { flow: "lu-private" })).status).toBe(201);
  });

  it("keeps to the inputs and to own repositories", async () => {
    const foreign = await start(admin, { flow: "lu-withrepo", vars: { github_repo: "acme/app" }, likeUser: true });
    expect([foreign.status, foreign.error()]).toEqual([403, '"acme/app" is not one of your repositories']);
    const set = await start(admin, { flow: "lu-plain", vars: { github_repo: "x/y" }, likeUser: true });
    expect([set.status, set.error()]).toEqual([403, 'you cannot set the var "github_repo"']);
  });

  it("wants likeUser to be true or false", async () => {
    for (const likeUser of ["yes", 1, null]) {
      const r = await start(admin, { flow: "lu-plain", likeUser });
      expect([r.status, r.error()]).toEqual([400, "likeUser must be true or false"]);
    }
    expect((await start(ann, { yaml: QUICK("x"), likeUser: "yes" })).status).toBe(400);
  });

  it("changes nothing for a user, and nothing for likeUser: false", async () => {
    expect((await start(ann, { yaml: QUICK("x"), likeUser: true })).status).toBe(403);
    expect((await start(ann, { flow: "lu-plain", likeUser: true })).status).toBe(201);
    expect((await start(admin, { yaml: QUICK("inline2", "", "inplace"), repo: tmp, likeUser: false })).status).toBe(201);
  });
});

describe("a role change", () => {
  it("a demoted admin loses admin rights on the next call", async () => {
    const dana = await signInAs(base, { name: "Dana", email: "dana@example.com", role: "admin" });
    expect((await call(dana, "GET", "/api/config")).status).toBe(200);
    const io = { isTTY: false, ask: async () => "", askHidden: async () => "", readStdinLine: async () => undefined, out: () => {} };
    expect(await userCommand({ positionals: ["role", "dana@example.com", "user"], values: {} }, io)).toBe(0);
    const denied = await call(dana, "GET", "/api/config");
    expect(denied.status).toBe(403);
    expect(JSON.parse(denied.text)).toEqual({ error: "not allowed for your role" });
    const session = await call(dana, "GET", "/api/session");
    expect(session.status).toBe(200);
    expect(JSON.parse(session.text).user.role).toBe("user");
    expect((await call(dana, "GET", "/api/runs")).status).toBe(200);
    expect(await userCommand({ positionals: ["role", "dana@example.com", "admin"], values: {} }, io)).toBe(0);
    expect((await call(dana, "GET", "/api/config")).status).toBe(200);
  });
});

describe("an invited Simple account (#823)", () => {
  it("is made by an admin, sets its password with the link, and asks its admin for a project", async () => {
    const before = (await call(admin, "GET", "/api/users")).json().length;
    for (const view of ["boss", "admin"]) {
      expect((await call(admin, "POST", "/api/users", { name: "Ivy", email: "ivy@example.com", role: "user", view })).status).toBe(400);
    }
    expect((await call(admin, "GET", "/api/users")).json()).toHaveLength(before);
    const made = await call(admin, "POST", "/api/users", { name: "Ivy", email: "ivy@example.com", role: "user", view: "simple" });
    expect(made.status).toBe(201);
    expect(made.json().user.view).toBe("simple");
    const set = await fetch(`${base}/api/set-password`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: made.json().token, password: TEST_PASSWORD }),
    });
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({ ok: true, guide: true });
    const ivy = await signInAs(base, { email: "ivy@example.com", create: false });
    expect((await call(ivy, "GET", "/api/starters")).status).toBe(403);
    expect((await call(ivy, "POST", "/api/starters/website/project", { name: "Site" })).status).toBe(403);
    const progress = await call(ivy, "GET", "/api/onboarding/progress");
    expect(progress.status).toBe(200);
    expect(progress.json().step).toBeNull();
  });
});

describe("lists", () => {
  it("shows a user their own runs and an admin all of them", async () => {
    const mine = await waitingRun(ann);
    const his = await waitingRun(bob);
    const ids = async (who: TestSession) => {
      const r = await call(who, "GET", "/api/runs");
      expect(r.status, r.text).toBe(200);
      return (r.json() as { runId: string }[]).map((x) => x.runId);
    };
    const a = await ids(ann);
    expect(a).toContain(mine);
    expect(a).not.toContain(his);
    for (const id of a) expect(runJson(id).owner).toBe(ann.user.id);
    const all = await ids(admin);
    expect(all).toEqual(expect.arrayContaining([mine, his]));
    expect(all.length).toBeGreaterThan(a.length);
  });

  it("gives a user only the published flows, in the user's view", async () => {
    const dir = join(repo, ".claude-factory", "flows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "bad.yaml"), "name: [");
    writeFileSync(join(dir, "my flow.yaml"), QUICK("x"));
    writeFileSync(join(dir, "a.b.yaml"), QUICK("x"));
    writeFileSync(join(dir, "unpub.yaml"), PRIVATE("unpub"));
    try {
      const list = (await call(ann, "GET", "/api/flows")).json() as Record<string, unknown>[];
      for (const f of list) expect(Object.keys(f).sort()).toEqual(["description", "fields", "name", "title", "usesTask", "version"]);
      const names = list.map((f) => f.name);
      expect(names).toContain("walk");
      for (const hidden of ["bad", "my flow", "a.b", "unpub", "feature"]) expect(names).not.toContain(hidden);
      expect(list.find((f) => f.name === "walk")).toEqual({ name: "walk", title: "walk", description: "", version: 1, usesTask: false, fields: [] });
      const adminList = (await call(admin, "GET", "/api/flows")).json() as Record<string, unknown>[];
      expect(adminList.map((f) => f.name)).toEqual(expect.arrayContaining(["bad", "my flow", "a.b"]));
      expect(adminList.find((f) => f.name === "walk")).toMatchObject({ scope: "repo", published: true });
      expect(adminList.every((f) => "path" in f && "scope" in f)).toBe(true);
    } finally {
      for (const f of ["bad.yaml", "my flow.yaml", "a.b.yaml", "unpub.yaml"]) rmSync(join(dir, f), { force: true });
    }
  });
});

describe("published flows", () => {
  const start = (who: TestSession, body: unknown) => call(who, "POST", "/api/runs", body);
  const put = (yaml: string, scope = "repo") => call(admin, "PUT", `/api/flows/${/^name: (\S+)/.exec(yaml)![1]}`, { yaml, scope });
  const GATED = (cmd: string, publish = "  enabled: true\n") =>
    `name: pinned\nworkspace: empty\npublish:\n${publish}steps:\n  - {id: gate, type: approval, message: "Go?"}\n  - {id: say, type: shell, run: "echo ${cmd}"}\n`;
  const stored = async (name: string) => ((await call(admin, "GET", `/api/flows/${name}`)).json() as { yaml: string }).yaml;
  const output = (id: string) => (runJson(id).history as { output: string }[]).map((h) => h.output).join("\n");

  it("does not start a flow that is not published, or a built-in one", async () => {
    expect((await put(PRIVATE("unpublished"))).status).toBe(200);
    for (const flow of ["unpublished", "issue-plan"]) {
      const r = await start(ann, { flow });
      expect([flow, r.status, r.error()]).toEqual([flow, 404, "flow not found"]);
    }
    expect((await start(admin, { flow: "unpublished" })).status).toBe(201);
    await ctx.scheduler.idle();
  });

  it("lists and starts a copy of a built-in flow once the admin publishes it", async () => {
    const flow = parse(readFileSync(resolve("tests/fixtures/flows/feature.yaml"), "utf8")); // a plain flow (retired from flows/)
    flow.workspace = "empty"; // users cannot start a worktree flow
    flow.publish = { enabled: true, name: "Build a feature" };
    expect((await put(stringify(flow))).status).toBe(200);
    try {
      const listed = ((await call(ann, "GET", "/api/flows")).json() as { name: string; title: string }[]).find((f) => f.name === "feature");
      expect(listed?.title).toBe("Build a feature");
      const r = await start(ann, { flow: "feature", task: "t" });
      expect(r.status).toBe(201);
      ctx.scheduler.cancel((r.json() as { runId: string }).runId);
      await ctx.scheduler.idle();
    } finally {
      rmSync(join(repo, ".claude-factory", "flows", "feature.yaml"), { force: true });
    }
  });

  const VARS = `name: ruled
workspace: empty
vars:
  secret: s1
  shown: v1
  topic: ""
  github_repo: other/thing
publish:
  enabled: true
  vars:
    shown: {mode: fixed, label: Shown}
    topic: {mode: input, label: Topic, required: true}
    secret: {mode: hidden}
steps:
  - {id: a, type: shell, run: "true"}
`;

  it("lets a user set inputs only, and shows fixed values", async () => {
    expect((await put(VARS)).status).toBe(200);
    const list = (await call(ann, "GET", "/api/flows")).json() as { name: string; fields: unknown[] }[];
    expect(list.find((f) => f.name === "ruled")?.fields).toEqual([
      { name: "shown", mode: "fixed", label: "Shown", value: "v1", required: false },
      { name: "topic", mode: "input", label: "Topic", value: "", required: true },
    ]);
    for (const key of ["secret", "shown", "nothing", "constructor"]) {
      const r = await start(ann, { flow: "ruled", vars: { topic: "x", [key]: "y" } });
      expect([key, r.status, r.error()]).toEqual([key, 403, `you cannot set the var "${key}"`]);
    }
  });

  it("wants a required input", async () => {
    for (const vars of [{}, { topic: "" }, { topic: "   " }]) {
      const r = await start(bob, { flow: "ruled", vars });
      expect([r.status, r.error()]).toEqual([400, 'fill in "Topic"']);
    }
  });

  it("keeps the flow's value for a hidden var and gives the run the user's input", async () => {
    const r = await start(bob, { flow: "ruled", vars: { topic: "t1" } });
    expect(r.status).toBe(201);
    const { runId } = r.json() as { runId: string };
    await ctx.scheduler.wait(runId);
    expect(runJson(runId).vars).toMatchObject({ secret: "s1", shown: "v1", topic: "t1" });
  });

  it("hands an input to a shell step as text, never as a command", async () => {
    const yaml = `name: echoer\nworkspace: empty\nvars: {topic: ""}\npublish:\n  enabled: true\n  vars:\n    topic: {mode: input}\nsteps:\n  - {id: say, type: shell, run: 'echo "got:$FACTORY_VAR_TOPIC"'}\n`;
    expect((await put(yaml)).status).toBe(200);
    const marker = join(tmp, "pwned");
    const r = await start(ann, { flow: "echoer", vars: { topic: `x; touch ${marker}` } });
    expect(r.status).toBe(201);
    const { runId } = r.json() as { runId: string };
    await ctx.scheduler.wait(runId);
    expect(output(runId)).toContain(`got:x; touch ${marker}`);
    expect(existsSync(marker)).toBe(false);
    const bad = await put(yaml.replace('"got:$FACTORY_VAR_TOPIC"', "{{vars.topic}}"));
    expect(bad.status).toBe(400);
  });

  it("refuses a var named __proto__ with 400", async () => {
    const r = await start(ann, { flow: "walk", vars: { ["__proto__"]: "x" } });
    expect(r.status).toBe(400);
    expect(r.error()).toContain("invalid var");
  });

  it("refuses a fixed repository that is not the user's", async () => {
    const r = await start(ann, { flow: "ruled", vars: { topic: "t" } });
    expect([r.status, r.error()]).toEqual([403, "this flow works on a repository that is not one of yours"]);
  });

  it("refuses to save a published flow with a sub-flow step", async () => {
    const yaml = "name: nested\nworkspace: empty\npublish:\n  enabled: true\nsteps:\n  - {id: s, type: flow, flow: walk}\n";
    const r = await put(yaml);
    expect(r.status).toBe(400);
    expect(r.error()).toContain("a flow published to users cannot have sub-flow steps");
    expect((await put(yaml.replace("enabled: true", "enabled: false"))).status).toBe(200);
  });

  it("keeps the version a run started with and raises it when the flow changes", async () => {
    const first = await put(GATED("one"));
    expect(first.status).toBe(200);
    expect(first.json()).toMatchObject({ version: 1 });
    expect(await stored("pinned")).toContain("version: 1");
    const a = await start(ann, { flow: "pinned" });
    const idA = (a.json() as { runId: string }).runId;
    expect((await ctx.scheduler.wait(idA))?.status).toBe("waiting");

    const second = await put(GATED("two"));
    expect(second.json()).toMatchObject({ version: 2 });
    expect(await stored("pinned")).toContain("version: 2");

    expect((await call(ann, "POST", `/api/runs/${idA}/approve`, {})).status).toBe(202);
    await ctx.scheduler.idle();
    expect(output(idA)).toContain("one");
    expect(runJson(idA).flowDef.publish.version).toBe(1);

    const b = await start(ann, { flow: "pinned" });
    const idB = (b.json() as { runId: string }).runId;
    expect((await ctx.scheduler.wait(idB))?.status).toBe("waiting");
    expect(runJson(idB).flowDef.publish.version).toBe(2);
    await call(ann, "POST", `/api/runs/${idB}/approve`, {});
    await ctx.scheduler.idle();
    expect(output(idB)).toContain("two");

    expect((await put(GATED("two"))).json()).toMatchObject({ version: 2 });
    expect(await stored("pinned")).toContain("version: 2");

    const off = await put(GATED("two", "  enabled: false\n"));
    expect(off.status).toBe(200);
    expect(off.json()).not.toHaveProperty("version");
  });

  it("compares with the copies of every scope", async () => {
    const yaml = (cmd: string) => `name: scoped\nworkspace: empty\npublish:\n  enabled: true\n  version: 2\nsteps:\n  - {id: a, type: shell, run: "${cmd}"}\n`;
    expect((await put(yaml("true"), "global")).json()).toMatchObject({ version: 2 });
    expect((await put(yaml("echo changed"), "repo")).json()).toMatchObject({ version: 3 });
  });
});

describe("repositories over HTTP", () => {
  it("adds, refuses and removes", async () => {
    expect((await call(ann, "POST", "/api/repos", { name: "acme/extra" })).status).toBe(201);
    expect((await call(ann, "POST", "/api/repos", { name: "acme/extra" })).status).toBe(409);
    for (const name of ["owner/repo", "Owner/Repo", "a/..", "nope"]) expect((await call(ann, "POST", "/api/repos", { name })).status, name).toBe(400);
    expect((await call(ann, "GET", "/api/repos")).json().map((r: { url: string }) => r.url)).toEqual(["https://github.com/acme/app", "https://github.com/acme/extra"]);
    expect((await call(cy, "GET", "/api/repos")).json()).toEqual([]);
    expect((await call(ann, "DELETE", "/api/repos/acme/extra")).status).toBe(200);
    const again = await call(ann, "DELETE", "/api/repos/acme/extra");
    expect([again.status, again.error()]).toEqual([404, "no such repository"]);
  });

  it("answers an unreadable repos.json with plain text and logs no path", async () => {
    const file = join(tmp, "home", "repos.json");
    const aside = `${file}.aside`;
    renameSync(file, aside);
    mkdirSync(file);
    logs.length = 0;
    try {
      const list = await call(ann, "GET", "/api/repos");
      expect([list.status, list.error()]).toEqual([500, "the repository list is not working; see the server log"]);
      const run = await call(ann, "POST", "/api/runs", { flow: "withrepo", vars: { github_repo: "acme/app" } });
      expect([run.status, run.error()]).toEqual([500, "the repository list is not working; see the server log"]);
      expect(logs).toContain("repos: repos.json unreadable");
      expect(logs.join("\n")).not.toContain(tmp);
      expect(list.text + run.text).not.toContain(tmp);
    } finally {
      rmSync(file, { recursive: true });
      renameSync(aside, file);
    }
    expect((await call(ann, "GET", "/api/repos")).status).toBe(200);
  });
});

const ctl = () => ctx.config().controller;

describe("the controller switch of a repository over HTTP (#1317)", () => {
  it("is set by an admin, shows in the repository rows, and stops an approval until it is turned on again", async () => {
    const repoId = ((await call(ann, "GET", "/api/repos")).json() as { id: string; github?: string }[]).find((r) => r.github === "acme/app")!.id;
    addRepoWatcher(repoId, { id: "sw" });
    const path = `/api/admin/repos/${repoId}/controller`;
    const row = async () => ((await call(admin, "GET", "/api/admin/repos")).json() as { id: string; controller?: { on: boolean; foundryOn: boolean } }[]).find((r) => r.id === repoId)!;
    const fake = { checksFor: async () => ({ describe: () => ({}), rules: { read: undefined, flowVars: () => ({}) }, flowError: () => undefined, local: false, references: () => undefined }), redactor: emptyRedactor, settings: () => ctl() };
    try {
      expect((await call(ann, "PUT", path, { on: false })).status).toBe(403);
      expect((await call(admin, "PUT", path, { on: "no" })).status).toBe(400);
      expect((await call(admin, "PUT", path, [])).status).toBe(400);
      expect((await row()).controller).toEqual({ on: true, foundryOn: true });
      expect((await offerControllerSuggestion({ repoId, watcherId: "sw", path: "every", value: "30m", reason: "runs are late", effect: "checks more often" }, fake)).status).toBe("pending");
      const sid = ((await call(admin, "GET", `/api/admin/controller-suggestions?repo=${repoId}`)).json() as { id: string }[])[0]!.id;
      const shown = ((await call(admin, "POST", `/api/admin/controller-suggestions/${sid}/preview`, {})).json() as { shown: string }).shown;

      const off = await call(admin, "PUT", path, { on: false });
      expect([off.status, off.json()]).toEqual([200, { on: false, foundryOn: true }]);
      expect((await row()).controller).toEqual({ on: false, foundryOn: true });
      const refused = await call(admin, "POST", `/api/admin/controller-suggestions/${sid}/approve`, { shown });
      expect([refused.status, refused.text]).toEqual([409, expect.stringContaining("off for this repository")]);
      expect(listRepoWatchers().find((w) => w.id === "sw")!.every).not.toBe("30m");

      expect((await call(admin, "PUT", path, { on: true })).status).toBe(200);
      expect((await call(admin, "POST", `/api/admin/controller-suggestions/${sid}/approve`, { shown })).status).toBe(200);
      expect(listRepoWatchers().find((w) => w.id === "sw")!.every).toBe("30m");
    } finally {
      removeRepoWatcher(repoId, "sw", { by: "test" });
    }
  });
});

describe("the Docker-for-tests switch of a repository over HTTP (#1240)", () => {
  it("is set by an admin with an audit line, shows the effective state in the rows, and covers every record of the repository", async () => {
    const mine = ((await call(ann, "GET", "/api/repos")).json() as { id: string; github?: string }[]).find((r) => r.github === "acme/app")!.id;
    const path = (id: string) => `/api/admin/repos/${id}/run-docker`;
    const rows = async () => (await call(admin, "GET", "/api/admin/repos")).json() as { id: string; url: string; runDocker?: { on: boolean } }[];
    const on = async (id: string) => (await rows()).find((r) => r.id === id)?.runDocker?.on;
    const audits = () => readFileSync(auditPath(), "utf8").split("\n").filter((l) => l.includes("Docker for tests"));
    // an old install can hold a second record of the same repository: write it next to the first
    const file = reposPath();
    const original = readFileSync(file, "utf8");
    const parsed = JSON.parse(original) as { repos: { id: string; owner: string; url: string }[] };
    const twin = { ...parsed.repos.find((r) => r.id === mine)!, id: randomUUID(), owner: randomUUID() };
    writeFileSync(file, JSON.stringify({ ...parsed, repos: [...parsed.repos, twin] }));
    try {
      expect((await call(ann, "PUT", path(mine), { on: true })).status).toBe(403);
      for (const bad of [{ on: "yes" }, {}, []]) expect((await call(admin, "PUT", path(mine), bad)).status).toBe(400);
      expect(await on(mine)).toBe(false);
      const before = audits().length;
      const turned = await call(admin, "PUT", path(mine), { on: true });
      expect([turned.status, turned.json()]).toEqual([200, { on: true }]);
      expect(audits()).toHaveLength(before + 1);
      expect((await call(admin, "PUT", path(mine), { on: true })).status).toBe(200);
      expect(audits()).toHaveLength(before + 1); // unchanged: no new line
      // one record of the repository is allowed: both rows say on
      expect([await on(mine), await on(twin.id)]).toEqual([true, true]);
      // turning off through the other record removes the first one too
      expect((await call(admin, "PUT", path(twin.id), { on: false })).json()).toEqual({ on: false });
      expect([await on(mine), await on(twin.id)]).toEqual([false, false]);
      expect(readRunDockerAllowed().size).toBe(0);
    } finally {
      writeFileSync(file, original);
    }
  });
});

describe("the environments of a repository over HTTP (#1812)", () => {
  it("are set by an admin only, checked with the field path, saved with one audit line, and cleared", async () => {
    const mine = ((await call(ann, "GET", "/api/repos")).json() as { id: string; github?: string }[]).find((r) => r.github === "acme/app")!.id;
    const path = `/api/admin/repos/${mine}/environments`;
    const audits = () => readFileSync(auditPath(), "utf8").split("\n").filter((l) => l.includes("environments: "));
    const list = [{ name: "staging", github_environment: "staging" }, { name: "prod", github_environment: "production", production: true }];
    try {
      expect((await call(ann, "PUT", path, { environments: list })).status).toBe(403);
      const before = audits().length;
      const put = await call(admin, "PUT", path, { environments: list });
      expect([put.status, put.json()]).toEqual([200, { environments: list, preview_environment: null }]);
      expect(audits()).toHaveLength(before + 1);
      expect(audits()[before]).toContain("environments: staging, prod");
      expect((await call(admin, "PUT", path, { environments: list })).status).toBe(200);
      expect(audits()).toHaveLength(before + 1); // unchanged: no new line
      const bad = await call(admin, "PUT", path, { environments: [{ name: "Staging!", github_environment: "s" }] });
      expect(bad.status).toBe(400);
      expect((bad.json() as { error: string }).error).toMatch(/^environments\.0\.name:/);
      const yaml = await call(admin, "PUT", path, { environments: "- name: staging\n  github_environment: staging" });
      expect([yaml.status, (yaml.json() as { environments: unknown[] }).environments]).toEqual([200, [{ name: "staging", github_environment: "staging" }]]);
    } finally {
      const cleared = await call(admin, "PUT", path, { environments: null });
      expect([cleared.status, cleared.json()]).toEqual([200, { environments: [], preview_environment: null }]);
    }
  });

  it("take the preview environment (#1791): saved and read back, an unknown name saves nothing, null clears, a body without the key leaves it", async () => {
    const mine = ((await call(ann, "GET", "/api/repos")).json() as { id: string; github?: string }[]).find((r) => r.github === "acme/app")!.id;
    const path = `/api/admin/repos/${mine}/environments`;
    const list = [{ name: "preview", github_environment: "Preview", workflow: "preview.yml" }, { name: "bare", github_environment: "Bare" }];
    const setting = async () => ((await call(admin, "GET", `/api/repos/${mine}/environments`)).json() as { preview_environment: string | null }).preview_environment;
    try {
      expect((await call(ann, "PUT", path, { environments: list, preview_environment: "preview" })).status).toBe(403);
      const put = await call(admin, "PUT", path, { environments: list, preview_environment: "preview" });
      expect([put.status, (put.json() as { preview_environment: string }).preview_environment]).toEqual([200, "preview"]);
      expect(await setting()).toBe("preview");
      // a bad value is a 400 and nothing is saved: neither the setting nor the list
      for (const bad of ["nope", "bare"]) {
        const r = await call(admin, "PUT", path, { environments: [], preview_environment: bad });
        expect([r.status, (r.json() as { error: string }).error.startsWith("preview_environment:")]).toEqual([400, true]);
      }
      expect(await setting()).toBe("preview");
      // no key: unchanged
      expect((await call(admin, "PUT", path, { environments: list })).status).toBe(200);
      expect(await setting()).toBe("preview");
      const cleared = await call(admin, "PUT", path, { environments: list, preview_environment: null });
      expect([cleared.status, (cleared.json() as { preview_environment: null }).preview_environment]).toEqual([200, null]);
      expect(await setting()).toBeNull();
    } finally {
      await call(admin, "PUT", path, { environments: null, preview_environment: null });
    }
  });
});

describe("the environments of a repository read over HTTP (#1813)", () => {
  it("are read by the owner and an admin only, and a save empties the cache", async () => {
    const mine = ((await call(ann, "GET", "/api/repos")).json() as { id: string; github?: string }[]).find((r) => r.github === "acme/app")!.id;
    const get = `/api/repos/${mine}/environments`;
    const put = `/api/admin/repos/${mine}/environments`;
    const list = [{ name: "prod", github_environment: "production", production: true }];
    try {
      for (const who of [ann, admin]) {
        const r = await call(who, "GET", get);
        expect([r.status, r.json()]).toEqual([200, { environments: [], list: [], preview_environment: null }]);
      }
      expect((await call(bob, "GET", get)).status).toBe(404);
      expect((await call(admin, "PUT", put, { environments: list })).status).toBe(200);
      const read = await call(ann, "GET", get);
      const body = read.json() as { environments: { name: string; production: boolean; deployed: { state: string } }[] };
      expect(read.status).toBe(200);
      expect(body.environments.map((e) => [e.name, e.production])).toEqual([["prod", true]]);
      expect(["deployed", "none", "unknown"]).toContain(body.environments[0]!.deployed.state);
      // fill the shared cache, then a save over HTTP empties it
      const reader: DeploymentReader = { deployments: async () => [], statuses: async () => [] };
      const entry = { id: "x", environments: [{ name: "prod", github_environment: "production" }] };
      await repoEnvironments({ id: "x", url: "https://github.com/acme/app", method: "github-token" }, entry, { reader, signIn: async (fn) => ({ ok: true, value: await fn() }) });
      expect(environmentReadsCached()).toBeGreaterThan(0);
      expect((await call(admin, "PUT", put, { environments: list })).status).toBe(200);
      expect(environmentReadsCached()).toBe(0);
    } finally {
      await call(admin, "PUT", put, { environments: null });
    }
  });
});

describe("the own run image of a repository over HTTP (#1464)", () => {
  const REF = `example.invalid/me/java-run:1@sha256:${"a".repeat(64)}`;
  it("is named by its owner, only as a digest, and allowed only by an administrator's config", async () => {
    const mine = ((await call(ann, "GET", "/api/repos")).json() as { id: string; github?: string }[]).find((r) => r.github === "acme/app")!.id;
    const path = `/api/repos/${mine}/run-image`;
    const view = async (who: TestSession) => (await call(who, "GET", path)).json() as { image: string | null; allowed: boolean; containers: string };
    const config = (await call(admin, "GET", "/api/config")).json() as { containers: { allowed_images: string[] } };
    try {
      expect(await view(ann)).toMatchObject({ image: null, allowed: false });
      for (const bad of [{ image: "example.invalid/me/java-run:1" }, { image: 5 }, {}, { image: REF, other: 1 }]) expect((await call(ann, "PUT", path, bad)).status).toBe(400);
      const put = await call(ann, "PUT", path, { image: REF });
      expect([put.status, put.json()]).toMatchObject([200, { image: REF, allowed: false, base: null }]);
      expect((await call(bob, "GET", path)).status).toBe(404);
      expect((await call(bob, "PUT", path, { image: null })).status).toBe(404);
      expect((await view(admin)).image).toBe(REF);
      // a user cannot allow it; the list is unchanged
      const denied = await call(ann, "PUT", "/api/config", { ...config, containers: { ...config.containers, allowed_images: [REF] } });
      expect(denied.status).toBe(403);
      expect((await view(ann)).allowed).toBe(false);
      // only digests are accepted in the list
      const loose = await call(admin, "PUT", "/api/config", { ...config, containers: { ...config.containers, allowed_images: ["example.invalid/me/java-run:1"] } });
      expect(loose.status).toBe(400);
      // an administrator allows it
      const allowed = await call(admin, "PUT", "/api/config", { ...config, containers: { ...config.containers, allowed_images: [REF] } });
      expect(allowed.status).toBe(200);
      expect((await view(ann)).allowed).toBe(true);
      // an administrator may clear it for any repository
      expect((await call(admin, "PUT", path, { image: null })).json()).toMatchObject({ image: null, allowed: false });
      expect(readFileSync(auditPath(), "utf8")).toContain("run image: ");
    } finally {
      await call(admin, "PUT", "/api/config", config);
      await call(admin, "PUT", path, { image: null });
    }
  });
});

describe("suggestions of the controller over HTTP (#1316)", () => {
  it("approves a persisted suggestion through the real checks, refuses a stale shown and keeps a dismissal on disk", async () => {
    const repoId = ((await call(ann, "GET", "/api/repos")).json() as { id: string; github?: string }[]).find((r) => r.github === "acme/app")!.id;
    addRepoWatcher(repoId, { id: "sugg" });
    const fake = { checksFor: async () => ({ describe: () => ({}), rules: { read: undefined, flowVars: () => ({}) }, flowError: () => undefined, local: false, references: () => undefined }), redactor: emptyRedactor, settings: () => ctl() };
    const offer = (value: string) => offerControllerSuggestion({ repoId, watcherId: "sugg", path: "every", value, reason: "runs are late", effect: "checks more often" }, fake);
    const sugg = (path = "") => `/api/admin/controller-suggestions${path}`;
    try {
      expect((await offer("30m")).status).toBe("pending");
      const listed = (await call(admin, "GET", sugg(`?repo=${repoId}`))).json() as { id: string }[];
      expect(listed).toHaveLength(1);
      const sid = listed[0]!.id;
      expect((await call(ann, "GET", sugg())).status).toBe(403);
      const preview = await call(admin, "POST", sugg(`/${sid}/preview`), {});
      expect(preview.status, preview.text).toBe(200);
      const shown = (preview.json() as { shown: string }).shown;
      expect((await call(admin, "POST", sugg(`/${sid}/approve`), { shown: "b".repeat(64) })).status).toBe(409);
      expect(listRepoWatchers().find((w) => w.id === "sugg")!.every).not.toBe("30m");
      const done = await call(admin, "POST", sugg(`/${sid}/approve`), { shown });
      expect(done.status, done.text).toBe(200);
      expect(listRepoWatchers().find((w) => w.id === "sugg")!.every).toBe("30m");
      expect(((await call(admin, "GET", "/api/admin/setting-backups")).json() as { actor: string }[])[0]!.actor).toBe("controller");
      expect((await call(admin, "GET", sugg())).json()).toEqual([]);

      expect((await offer("45m")).status).toBe("pending");
      const next = ((await call(admin, "GET", sugg())).json() as { id: string }[])[0]!.id;
      expect((await call(admin, "POST", sugg(`/${next}/dismiss`))).status).toBe(200);
      expect(readFileSync(controllerSuggestionsPath(), "utf8")).toContain(suggestionKey(repoId, "sugg", "every", "45m"));
      expect((await offer("45m")).status).toBe("dismissed-before");
    } finally {
      removeRepoWatcher(repoId, "sugg", { by: "test" });
    }
  });
});

describe("security review", () => {
  const start = (who: TestSession, body: unknown) => call(who, "POST", "/api/runs", body);

  it("resume with from is for admins only", async () => {
    const mine = await waitingRun(ann);
    const r = await call(ann, "POST", `/api/runs/${mine}/resume`, { from: "say" });
    expect([r.status, r.error()]).toEqual([403, "only an admin can restart a run from a step"]);
    const theirs = await waitingRun(admin);
    expect((await call(admin, "POST", `/api/runs/${theirs}/resume`, { from: "say" })).status).toBe(202);
    await ctx.scheduler.idle();
  });

  it("a flow that works in the server's folder is not for users", async () => {
    expect((await call(admin, "PUT", "/api/flows/ip", { yaml: QUICK("ip", "", "inplace"), scope: "repo" })).status).toBe(200);
    expect((await start(ann, { flow: "ip" })).status).toBe(403);
    expect((await start(admin, { flow: "ip", likeUser: true })).status).toBe(403);
    expect((await start(admin, { flow: "ip" })).status).toBe(201);
    await ctx.scheduler.idle();
    for (const [who, path] of [[ann, "/api/flows"], [admin, "/api/flows?published=1"]] as const) {
      const list = (await call(who, "GET", path)).json() as { name: string }[];
      expect(list.map((f) => f.name)).not.toContain("ip");
      expect(list.map((f) => f.name)).toContain("walk");
    }
  });

  it("a flow that works in a branch of the server's folder is not for users", async () => {
    expect((await call(admin, "PUT", "/api/flows/wtx", { yaml: QUICK("wtx", "", "worktree"), scope: "repo" })).status).toBe(200);
    const r = await start(ann, { flow: "wtx" });
    expect([r.status, r.error()]).toEqual([403, "this flow works in a branch of the server's folder; only an admin can start it"]);
    expect((await start(admin, { flow: "wtx", likeUser: true })).status).toBe(403);
    const ok = await start(admin, { flow: "wtx" });
    expect(ok.status).toBe(201);
    const { runId } = ok.json() as { runId: string };
    await ctx.scheduler.wait(runId);
    expect(runJson(runId)).toMatchObject({ status: "succeeded", branch: expect.stringMatching(/^factory\//) });
    for (const [who, path] of [[ann, "/api/flows"], [admin, "/api/flows?published=1"]] as const) {
      const list = (await call(who, "GET", path)).json() as { name: string }[];
      expect(list.map((f) => f.name)).not.toContain("wtx");
      expect(list.map((f) => f.name)).toContain("walk");
    }
  });

  it("shows the time per size of a run's tests to its owner only", async () => {
    const mine = await waitingRun(ann);
    const files = [
      { file: "a.test.ts", tests: 3, time: 0.1, result: "passed", size: "small" },
      { file: "b.test.ts", tests: 4, time: 0.5, result: "passed", size: "large" },
    ];
    writeFileSync(join(runsDir, mine, "test-times.json"), JSON.stringify({ version: 1, files, extra: "x" }));
    const path = `/api/runs/${mine}/test-times`;
    const res = await call(ann, "GET", path);
    expect(res.status).toBe(200);
    const body = res.json() as Record<string, unknown>;
    expect(body.sizes).toEqual({ small: { files: 1, tests: 3, time: 0.1 }, medium: { files: 0, tests: 0, time: 0 }, large: { files: 1, tests: 4, time: 0.5 } });
    expect(body).not.toHaveProperty("files");
    expect(body).not.toHaveProperty("extra");
    const other = await call(bob, "GET", path);
    expect(other.status).toBe(404);
    expect(other.json()).toEqual({ error: "run not found" });
    await ctx.scheduler.idle();
  });

  it("the changes of such a run are for admins only", async () => {
    const mine = await waitingRun(ann);
    const copy = "inplace-run";
    mkdirSync(join(runsDir, copy));
    const j = runJson(mine);
    writeFileSync(join(runsDir, copy, "run.json"), JSON.stringify({ ...j, runId: copy, runDir: join(runsDir, copy), flowDef: { ...j.flowDef, workspace: "inplace" } }));
    expect((await call(ann, "GET", `/api/runs/${copy}/diff`)).status).toBe(403);
    expect((await call(admin, "GET", `/api/runs/${copy}/diff`)).status).toBe(200);
    expect((await call(ann, "GET", `/api/runs/${mine}/diff`)).status).toBe(200);
  });
});

/** A published flow that is a release-build flow: its step mentions the tool. */
const RELEASE = (name: string, ref: "input" | "fixed" | "none") =>
  `name: ${name}\nworkspace: empty\nvars:\n  github_repo: owner/repo\n  ref: ${ref === "fixed" ? "feature" : "main"}\npublish:\n  enabled: true\n  vars:\n    github_repo: {mode: input}\n${ref === "input" ? "    ref: {mode: input}\n" : ref === "fixed" ? "    ref: {mode: fixed}\n" : ""}steps:\n  - {id: a, type: shell, run: "# $FACTORY_TOOLS/release-build"}\n`;

describe("plugin rules", () => {
  const rule = { plugin: "acme", method: "GET" as const, path: "a/b.js", roles: ["user" as const], note: "n" };
  const adminOnly = { ...rule, path: "c.js", roles: ["admin" as const] };
  const entries = [{ name: "acme", rules: [rule, adminOnly] }];
  const who = (role: string) => ({ role }) as never;

  it("finds a rule only for the plugin, the GET method and the exact file path", () => {
    expect(findPluginRule(entries, "GET", "acme", "a/b.js")).toBe(rule);
    expect(findPluginRule(entries, "POST", "acme", "a/b.js")).toBeUndefined();
    expect(findPluginRule(entries, "GET", "other", "a/b.js")).toBeUndefined();
    expect(findPluginRule(entries, "GET", "acme", "a/../a/b.js")).toBeUndefined();
    expect(findPluginRule(entries, "GET", "acme", "")).toBeUndefined();
    expect(findPluginRule([], "GET", "acme", "a/b.js")).toBeUndefined();
  });

  it("lets a listed role pass, refuses another with 403, and lets an admin pass every rule", () => {
    expect(() => authorizePlugin(who("user"), rule)).not.toThrow();
    expect(() => authorizePlugin(who("admin"), rule)).not.toThrow();
    expect(() => authorizePlugin(who("admin"), adminOnly)).not.toThrow();
    expect(() => authorizePlugin(who("user"), adminOnly)).toThrow(expect.objectContaining({ status: 403 }));
  });
});

describe("release-build refs", () => {
  const flowOf = (ref: "input" | "fixed" | "none") => parseFlow(RELEASE("rb", ref));
  const vars = { github_repo: "acme/app", ref: "main" };

  it("knows a release-build flow by its name or by its tool", () => {
    expect(isReleaseBuildFlow(flowOf("input"))).toBe(true);
    expect(isReleaseBuildFlow(parseFlow(PRIVATE("release-build")))).toBe(true);
    expect(isReleaseBuildFlow(parseFlow(PRIVATE("other")))).toBe(false);
  });

  it("allows the default branch only", () => {
    const f = flowOf("input");
    expect(checkReleaseRef(f, { ref: "main" }, vars, "main").ref).toBe("main");
    expect(() => checkReleaseRef(f, { ref: "feature" }, vars, "main")).toThrow('default branch of acme/app ("main"), not "feature"');
    expect(() => checkReleaseRef(f, { ref: "abc1234" }, vars, "main")).toThrow(HttpError);
    expect(() => checkReleaseRef(f, { ref: "main " }, vars, "main")).toThrow(HttpError);
  });

  it("uses the default branch when nothing is given, also a different one", () => {
    expect(checkReleaseRef(flowOf("input"), {}, vars, "develop").ref).toBe("develop");
    expect(checkReleaseRef(flowOf("input"), { ref: "" }, vars, "develop").ref).toBe("develop");
    expect(() => checkReleaseRef(flowOf("input"), { ref: "main" }, vars, "develop")).toThrow(HttpError);
  });

  it("ignores a ref the flow does not publish", () => {
    expect(checkReleaseRef(flowOf("none"), {}, { ...vars, ref: "feature" }, "main").ref).toBe("main");
  });

  it("refuses a fixed ref that is not the default branch, and accepts a fixed default branch", () => {
    expect(() => checkReleaseRef(flowOf("fixed"), {}, { ...vars, ref: "feature" }, "main")).toThrow(
      'this published flow builds "feature", not the default branch "main" of acme/app; only an admin can start it',
    );
    expect(checkReleaseRef(flowOf("fixed"), {}, { ...vars, ref: "main" }, "main").ref).toBe("main");
  });
});

describe("starting release-build through the server", () => {
  const start = (who: TestSession, body: unknown) => call(who, "POST", "/api/runs", body);
  const saveFlow = async (name: string, yaml: string) => expect((await call(admin, "PUT", `/api/flows/${name}`, { yaml, scope: "repo" })).status).toBe(200);

  beforeAll(async () => {
    await saveFlow("rb-input", RELEASE("rb-input", "input"));
    await saveFlow("rb-fixed", RELEASE("rb-fixed", "fixed"));
    expect((await call(admin, "POST", "/api/repos", { name: "adm/app" })).status).toBe(201);
  });

  it("lets a user build the default branch only", async () => {
    const bad = await start(ann, { flow: "rb-input", vars: { github_repo: "acme/app", ref: "feature" } });
    expect(bad.status).toBe(403);
    expect(bad.error()).toContain('not "feature"');
    expect((await start(ann, { flow: "rb-input", vars: { github_repo: "acme/app", ref: "main" } })).status).toBe(201);
    expect((await start(ann, { flow: "rb-input", vars: { github_repo: "acme/app" } })).status).toBe(201);
    expect((await start(ann, { flow: "rb-fixed", vars: { github_repo: "acme/app" } })).status).toBe(403);
  });

  it("lets an admin build any ref, unless the admin starts like a user", async () => {
    expect((await start(admin, { flow: "rb-input", vars: { github_repo: "adm/app", ref: "feature" } })).status).toBe(201);
    const like = await start(admin, { flow: "rb-input", vars: { github_repo: "adm/app", ref: "feature" }, likeUser: true });
    expect(like.status).toBe(403);
    expect(like.error()).toContain('not "feature"');
    await ctx.scheduler.idle();
  });
});

describe("roles and grants over HTTP (#1702)", () => {
  const start = (who: TestSession, body: unknown) => call(who, "POST", "/api/runs", body);
  const grant = (grants: unknown) => call(admin, "PUT", `/api/users/${ann.user.email}/grants`, { grants });
  const lines = () => readFileSync(auditPath(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { action: string; target?: string });
  const DENIED = "your role does not allow this here";
  let repoId: string;
  let waiting: string;

  beforeAll(async () => {
    waiting = await waitingRun(ann);
    const repos = (await call(ann, "GET", "/api/repos")).json() as { id: string }[];
    repoId = repos.find((r) => JSON.stringify(r).includes("acme/app"))!.id;
    expect((await call(admin, "PUT", "/api/flows/owned", { yaml: QUICK("owned", "vars:\n  github_repo: acme/app\n"), scope: "repo" })).status).toBe(200);
  });
  afterAll(async () => {
    await grant([]);
    await ctx.scheduler.idle();
  });

  it("lets an admin make roles and a user not", async () => {
    expect((await call(admin, "POST", "/api/roles", { name: "reader", permissions: ["see-work"] })).status).toBe(201);
    expect((await call(admin, "POST", "/api/roles", { name: "worker", permissions: ["see-work", "start-work"] })).status).toBe(201);
    expect((await call(admin, "POST", "/api/roles", { name: "releaser", permissions: ["see-work", "start-work", "release"] })).status).toBe(201);
    expect((await call(admin, "POST", "/api/roles", { name: "reader", permissions: [] })).status).toBe(409);
    expect((await call(admin, "PUT", "/api/roles/user", { permissions: [] })).status).toBe(409);
    expect((await call(admin, "DELETE", "/api/roles/admin")).status).toBe(409);
    expect((await call(ann, "POST", "/api/roles", { name: "mine", permissions: [] })).status).toBe(403);
    expect((await call(ann, "PUT", `/api/users/${ann.user.id}/grants`, { grants: [] })).status).toBe(403);
    const listed = (await call(admin, "GET", "/api/roles")).json() as { roles: { name: string }[] };
    expect(listed.roles.map((r) => r.name)).toEqual(["admin", "user", "reader", "releaser", "worker"]);
  });

  it("takes the approval away for a workspace, and still lets the run be read", async () => {
    expect((await grant([{ role: "reader", workspace: "default" }])).status).toBe(200);
    expect((await call(ann, "GET", `/api/runs/${waiting}`)).status).toBe(200);
    const denied = await call(ann, "POST", `/api/runs/${waiting}/approve`, {});
    expect(denied.status).toBe(403);
    expect(denied.error()).toBe(DENIED);
    // a run that names no repository is in the workspace of its job: the workspace grant still stops it
    const noRepo = await start(ann, { flow: "walk", task: "no repository" });
    expect(noRepo.status).toBe(403);
    expect(noRepo.error()).toBe(DENIED);
  });

  it("checks start-work and release against the repository of a started run", async () => {
    expect((await grant([{ role: "reader", repo: repoId }])).status).toBe(200);
    const none = await start(ann, { flow: "owned" });
    expect(none.status).toBe(403);
    expect(none.error()).toBe(DENIED);
    expect((await grant([{ role: "worker", repo: repoId }])).status).toBe(200);
    expect((await start(ann, { flow: "rb-input", vars: { github_repo: "acme/app" } })).status).toBe(403);
    expect((await start(ann, { flow: "owned" })).status).toBe(201);
    expect((await grant([{ role: "releaser", repo: repoId }])).status).toBe(200);
    expect((await start(ann, { flow: "rb-input", vars: { github_repo: "acme/app" } })).status).toBe(201);
  });

  it("lets a repository grant beat a workspace grant", async () => {
    expect((await grant([{ role: "reader", workspace: "default" }, { role: "worker", repo: repoId }])).status).toBe(200);
    expect((await start(ann, { flow: "owned" })).status).toBe(201);
    expect((await grant([{ role: "reader", workspace: "default" }])).status).toBe(200);
    expect((await start(ann, { flow: "owned" })).status).toBe(403);
  });

  it("refuses a bad grant and an admin account", async () => {
    expect((await grant([{ role: "nope", workspace: "default" }])).status).toBe(400);
    expect((await call(admin, "PUT", `/api/users/${admin.user.id}/grants`, { grants: [] })).status).toBe(409);
  });

  it("refuses to delete a role that is granted, and then deletes it and lets the run go on", async () => {
    const busy = await call(admin, "DELETE", "/api/roles/reader");
    expect(busy.status).toBe(409);
    expect(busy.error()).toBe("the role is granted to 1 account; take the grants away first");
    expect((await grant([])).status).toBe(200);
    expect((await call(ann, "POST", `/api/runs/${waiting}/approve`, {})).status).toBe(202);
    expect((await call(admin, "DELETE", "/api/roles/reader")).status).toBe(200);
    await ctx.scheduler.idle();
  });

  it("writes an audit line for each change", () => {
    const seen = lines().map((l) => l.action);
    for (const action of ["role-create", "grant-change", "role-delete"]) expect(seen, action).toContain(action);
    expect(lines().filter((l) => l.action === "role-create").map((l) => l.target)).toEqual(["reader", "worker", "releaser"]);
  });

  it("keeps a repository that a role is granted for, so removing it cannot drop the restriction", async () => {
    // a role that may remove repositories but not approve: without the guard, removing the record would end the restriction
    expect((await call(admin, "POST", "/api/roles", { name: "keeper", permissions: ["see-work", "manage-repos"] })).status).toBe(201);
    expect((await grant([])).status).toBe(200);
    expect((await call(ann, "POST", "/api/repos", { name: "acme/granted" })).status).toBe(201);
    const repos = (await call(ann, "GET", "/api/repos")).json() as { id: string }[];
    const id = repos.find((r) => JSON.stringify(r).includes("acme/granted"))!.id;
    expect((await grant([{ role: "keeper", repo: id }])).status).toBe(200);
    for (const path of [`/api/repos/${id}`, "/api/repos/acme/granted"]) {
      const refused = await call(ann, "DELETE", path);
      expect(refused.status, path).toBe(409);
      expect(refused.error()).toBe("a role is granted for this repository; take the grant away first");
    }
    expect(JSON.stringify((await call(ann, "GET", "/api/repos")).json())).toContain("acme/granted");
    expect((await grant([])).status).toBe(200);
    expect((await call(ann, "DELETE", `/api/repos/${id}`)).status).toBe(200);
    expect((await call(admin, "DELETE", "/api/roles/keeper")).status).toBe(200);
  });
});

describe("accepting a security finding (#1721)", () => {
  const FP = "a".repeat(64);
  const FP2 = "c".repeat(64);
  const FP3 = "e".repeat(64);
  const HEAD = "b".repeat(40);
  const finding = (fingerprint: string) => ({ fingerprint, tool: "t", rule: "r1", file: "a.ts", line: 3, level: "error", message: "bad" });
  // a secret-like reason: the redaction boundary is faked for this placeholder (see the mock at the top of the file)
  const tokenLike = "FAKE-SECRET-PLACEHOLDER";
  const DENIED = "your role does not allow this here";
  let id: string;
  const gateDir = () => join(runsDir, id, "merge-gate");
  const acceptedPath = () => join(runsDir, id, "logs", "security-accepted.json");
  const writeBlocking = (fingerprints: string[]) =>
    writeFileSync(join(gateDir(), "blocking.json"), JSON.stringify({ version: 1, base: "d".repeat(40), head: HEAD, level: "error", findings: fingerprints.map(finding), more: 0 }));
  const accept = (who: TestSession, body: unknown) => call(who, "POST", `/api/runs/${id}/security-gate/accept`, body);
  const good = (fingerprint: string) => ({ fingerprint, commit: HEAD, reason: "a false positive: the input is checked" });
  const view = async (who: TestSession) => (await call(who, "GET", `/api/runs/${id}/security-gate`)).json() as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const stored = () => (JSON.parse(readFileSync(acceptedPath(), "utf8")) as { accepted: Record<string, string>[] }).accepted;

  beforeAll(async () => {
    id = await waitingRun(ann);
    mkdirSync(gateDir(), { recursive: true });
    writeBlocking([FP, FP2]);
  });
  afterAll(async () => {
    await ctx.scheduler.idle();
  });

  it("shows the blocking findings, and that the owner may accept", async () => {
    const v = await view(ann);
    expect(v).toMatchObject({ state: "blocked", canAccept: true, openCount: 2, head: HEAD, busy: false });
    expect(v.findings).toHaveLength(2);
    expect(JSON.stringify(v)).not.toContain("snippet");
  });

  it("refuses a bad body with 400 and stores nothing", async () => {
    const bad: unknown[] = [
      { fingerprint: FP, commit: HEAD },
      { ...good(FP), reason: "   " },
      { ...good(FP), reason: "x".repeat(501) },
      { ...good(FP), reason: "line one\nline two" },
      { ...good(FP), reason: tokenLike },
      { ...good(FP), fingerprint: "nope" },
      { ...good(FP), commit: "nope" },
    ];
    for (const body of bad) expect((await accept(ann, body)).status, JSON.stringify(body)).toBe(400);
    expect(existsSync(acceptedPath())).toBe(false);
  });

  it("refuses a commit that is not the gate's head and a finding that is not listed, with 409", async () => {
    expect((await accept(ann, { ...good(FP), commit: "f".repeat(40) })).status).toBe(409);
    expect((await accept(ann, good("9".repeat(64)))).status).toBe(409);
    expect(existsSync(acceptedPath())).toBe(false);
  });

  it("stores who, when and why, writes an audit line, and shows it to the owner and to an admin", async () => {
    const r = await accept(ann, good(FP));
    expect(r.status).toBe(200);
    expect(stored()).toEqual([{ fingerprint: FP, commit: HEAD, by: ann.user.id, at: expect.any(String), reason: "a false positive: the input is checked" }]);
    // the record the evidence names, written with the acceptance and in logs/ (agent steps cannot write there)
    const records = readdirSync(join(runsDir, id, "logs")).filter((n) => /^acceptance-[0-9a-f]{16}\.json$/.test(n));
    expect(records).toHaveLength(1);
    expect(readFileSync(join(runsDir, id, "logs", records[0]!), "utf8")).toContain("a false positive: the input is checked");
    const audit = readFileSync(auditPath(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { action: string; target?: string; detail?: string });
    expect(audit.filter((l) => l.action === "security-accept")).toEqual([expect.objectContaining({ target: id, detail: FP.slice(0, 16) })]);
    const mine = await view(ann);
    expect(mine.openCount).toBe(1);
    expect(mine.findings[0].accepted).toMatchObject({ byYou: true, commit: HEAD });
    expect(mine.findings[0].accepted).not.toHaveProperty("by");
    expect((await view(admin)).findings[0].accepted.by).toBe(ann.user.id);
  });

  it("refuses the same finding twice, and another person's run", async () => {
    expect((await accept(ann, good(FP))).status).toBe(409);
    expect((await call(bob, "POST", `/api/runs/${id}/security-gate/accept`, good(FP2))).status).toBe(404);
  });

  it("answers 409 while another holder has the run's state lock, and 200 when it is released", async () => {
    const lock = join(runsDir, id, ".state.lock");
    mkdirSync(lock);
    // a live process that is not this one holds it, like a resume of another process
    writeFileSync(join(lock, "pid"), String(process.ppid));
    try {
      expect((await accept(ann, good(FP2))).status).toBe(409);
      expect(stored()).toHaveLength(1);
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
    expect((await accept(ann, good(FP2))).status).toBe(200);
    expect(stored()).toHaveLength(2);
  });

  it("never writes over an acceptance file it cannot read", async () => {
    writeBlocking([FP3]);
    writeFileSync(acceptedPath(), "{ broken");
    const r = await accept(ann, good(FP3));
    expect(r.status).toBe(500);
    expect(readFileSync(acceptedPath(), "utf8")).toBe("{ broken");
    expect((await view(ann)).acceptedUnreadable).toBe(true);
    rmSync(acceptedPath());
  });

  it("gives 403 and canAccept false to a role without the right, and 200 to a role with it", async () => {
    const grant = (grants: unknown) => call(admin, "PUT", `/api/users/${ann.user.email}/grants`, { grants });
    expect((await call(admin, "POST", "/api/roles", { name: "no-gate", permissions: ["see-work", "start-work", "approve"] })).status).toBe(201);
    expect((await call(admin, "POST", "/api/roles", { name: "guard", permissions: ["see-work", "accept-security-findings"] })).status).toBe(201);
    try {
      expect((await grant([{ role: "no-gate", workspace: "default" }])).status).toBe(200);
      const denied = await accept(ann, good(FP3));
      expect([denied.status, denied.error()]).toEqual([403, DENIED]);
      expect(existsSync(acceptedPath())).toBe(false);
      expect((await view(ann)).canAccept).toBe(false);
      expect((await grant([{ role: "guard", workspace: "default" }])).status).toBe(200);
      expect((await view(ann)).canAccept).toBe(true);
      expect((await accept(ann, good(FP3))).status).toBe(200);
    } finally {
      await grant([]);
      await call(admin, "DELETE", "/api/roles/no-gate");
      await call(admin, "DELETE", "/api/roles/guard");
    }
  });

  it("shows no findings and accepts none when the gate wrote no list", async () => {
    rmSync(join(gateDir(), "blocking.json"));
    expect((await view(ann)).state).toBe("none");
    expect((await accept(ann, good(FP3))).status).toBe(409);
  });
});

describe("workspaces", () => {
  const ids = { annA: "ann-a-run", annB: "ann-b-run", bobB: "bob-b-run" };
  let annDefault: string;
  let cyRun: string;
  let annSession: string;
  let appId: string;
  let movedId: string;
  let thingId: string;

  const repoId = async (who: TestSession, name: string) => {
    const list = (await call(who, "GET", "/api/repos")).json() as { id: string; github?: string }[];
    return list.find((r) => r.github === name)!.id;
  };
  /** A copy of a real run.json with another id, owner, workspace and repository. */
  const fabricate = (from: string, id: string, owner: string, workspace: string, githubRepo: string) => {
    mkdirSync(join(runsDir, id), { recursive: true });
    const real = runJson(from);
    writeFileSync(join(runsDir, id, "run.json"), JSON.stringify({ ...real, runId: id, runDir: join(runsDir, id), owner, workspace, vars: { ...(real.vars ?? {}), github_repo: githubRepo } }));
  };
  const runIds = async (who: TestSession, path = "/api/runs") => ((await call(who, "GET", path)).json() as { runId: string }[]).map((r) => r.runId);
  const hitIds = async (who: TestSession, q: string) => ((await call(who, "GET", `/api/search?q=${q}`)).json() as { groups: { hits: { id: string }[] }[] }).groups.flatMap((g) => g.hits.map((h) => h.id));

  beforeAll(async () => {
    // before the teams exist: Ann's second repository and a refinement session on it, a run each for Ann and Cy
    expect((await call(ann, "POST", "/api/repos", { name: "acme/moved" })).status).toBe(201);
    const made = await call(ann, "POST", "/api/refinement", { repo: "acme/moved", idea: "an idea" });
    expect(made.status).toBe(201);
    annSession = (made.json() as { id: string }).id;
    annDefault = await waitingRun(ann);
    cyRun = await waitingRun(cy);
    fabricate(annDefault, ids.annA, ann.user.id, "team-a", "acme/app");
    fabricate(annDefault, ids.annB, ann.user.id, "team-b", "acme/moved");
    fabricate(annDefault, ids.bobB, bob.user.id, "team-b", "other/thing");
    const list = [
      { id: "team-a", name: "A", members: [ann.user.id] },
      { id: "team-b", name: "B", members: [bob.user.id] },
    ];
    // the ids are read before the teams exist: afterwards the default-workspace repositories are hidden from team members
    appId = await repoId(ann, "acme/app");
    movedId = await repoId(ann, "acme/moved");
    thingId = await repoId(bob, "other/thing");
    expect(supplyWorkspaces({ owner: "test", plugin: "test", store: { list: () => list }, report: () => {} })).toBe("ok");
    for (const [id, workspace] of [[appId, "team-a"], [movedId, "team-b"], [thingId, "team-b"]] as const) {
      expect((await call(admin, "PUT", `/api/admin/repos/${id}/workspace`, { workspace })).status).toBe(200);
    }
  });
  afterAll(() => disposeWorkspaces("test"));

  it("answers 404 for every run rule on a run outside the caller's workspaces, and not for one inside", async () => {
    const rules = RULES.filter((r) => r.scope === "run");
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) {
      const path = (id: string) => `/api/${rule.path.replace(":id", id).replace(":n", "0")}`;
      const send = (id: string) => (rule.path.endsWith("/events") ? streamStatus(ann, path(id)).then((r) => ({ status: r.status, text: r.text })) : call(ann, rule.method, path(id), rule.method === "POST" ? {} : undefined));
      for (const id of [ids.annB, ids.bobB, annDefault]) {
        const x = await send(id);
        expect(x.status, `${ruleKey(rule)} ${id}`).toBe(404);
        expect(JSON.parse(x.text), `${ruleKey(rule)} ${id}`).toEqual({ error: "run not found" });
      }
    }
    expect((await call(ann, "GET", `/api/runs/${ids.annA}`)).status).toBe(200);
  });

  it("answers 404 for every repository rule on a repository outside the caller's workspaces, and nothing is removed", async () => {
    const rules = RULES.filter((r) => r.scope === "repo");
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) {
      const path = (id: string) => `/api/${rule.path.replace(":id", id).replace(":issue", "1")}`;
      const send = (id: string) => call(ann, rule.method, path(id), rule.method === "GET" || rule.method === "DELETE" ? undefined : {});
      const moved = await send(movedId);
      expect([moved.status, moved.error()], `${ruleKey(rule)} moved`).toEqual([404, "no such repository"]);
      // Bob's repository is answered by the handler as before (#817 changes nothing there); `PUT repos/:id/auth` checks the body first, so the empty body gives 400.
      expect([400, 404], `${ruleKey(rule)} bob's`).toContain((await send(thingId)).status);
    }
    const byName = await call(ann, "DELETE", "/api/repos/acme/moved");
    expect([byName.status, byName.error()]).toEqual([404, "no such repository"]);
    expect((await call(admin, "GET", "/api/admin/repos")).text).toContain("acme/moved");
    expect((await call(ann, "GET", `/api/repos/${appId}/ready`)).status).toBe(200);
  });

  it("answers 404 for every refinement rule on a session whose repository is outside the caller's workspaces", async () => {
    const rules = RULES.filter((r) => r.scope === "session");
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) {
      const path = `/api/${rule.path.replace(":id", annSession).replace(/:[a-z]+/g, "x")}`;
      const x = await call(ann, rule.method, path, rule.method === "GET" || rule.method === "DELETE" ? undefined : {});
      expect([x.status, x.error()], ruleKey(rule)).toEqual([404, "no such refinement session"]);
    }
  });

  it("leaves other workspaces out of the lists", async () => {
    for (const path of ["/api/runs", "/api/runs?archived=1"]) {
      const got = await runIds(ann, path);
      expect(got, path).not.toContain(ids.annB);
      expect(got, path).not.toContain(ids.bobB);
    }
    expect(await runIds(ann)).toContain(ids.annA);
    expect(await runIds(ann)).not.toContain(annDefault);
    expect((await call(ann, "GET", "/api/run-filters")).text).not.toContain("acme/moved");
    expect(await hitIds(ann, "ann-b-run")).toEqual([]);
    expect(await hitIds(ann, "moved")).toEqual([]);
    expect((await call(ann, "GET", "/api/repos")).text).not.toContain("acme/moved");
    const sessions = (await call(ann, "GET", "/api/refinement")).json() as { sessions: { id: string }[]; repos: string[] };
    expect(sessions.sessions.map((s) => s.id)).not.toContain(annSession);
    expect(sessions.repos).not.toContain("acme/moved");
    const outcomes = await call(ann, "GET", "/api/outcomes?days=90&repo=acme/moved");
    expect(outcomes.text).not.toContain(ids.annB);
    // the delivery measures (#1794): a repository outside the caller's workspaces is "no such repository", and a wrong window is a 400
    const delivery = await call(ann, "GET", "/api/delivery-measures?repo=acme/moved");
    expect([delivery.status, delivery.error()]).toEqual([404, "no such repository"]);
    expect((await call(ann, "GET", "/api/delivery-measures?days=14")).status).toBe(400);
    expect((await call(admin, "GET", "/api/delivery-measures?days=7")).status).toBe(200);
    expect(await runIds(bob)).toEqual([ids.bobB]);
  });

  it("refuses to start work on a repository outside the caller's workspaces", async () => {
    expect((await call(admin, "PUT", "/api/flows/wsflow", { yaml: QUICK("wsflow", "vars:\n  github_repo: owner/repo\n", "empty", ["github_repo"]), scope: "repo" })).status).toBe(200);
    const run = await call(ann, "POST", "/api/runs", { flow: "wsflow", vars: { github_repo: "acme/moved" } });
    expect([run.status, run.error()]).toEqual([403, '"acme/moved" is not one of your repositories']);
    expect((await call(ann, "POST", "/api/refinement", { repo: "acme/moved", idea: "again" })).status).toBe(403);
    expect((await call(ann, "GET", "/api/refinement/backlog?repo=acme/moved")).status).toBe(403);
  });

  it("keeps strict membership: a team member does not see default, an account in no team does", async () => {
    expect((await call(ann, "GET", `/api/runs/${annDefault}`)).status).toBe(404);
    expect((await call(cy, "GET", `/api/runs/${cyRun}`)).status).toBe(200);
    expect(await runIds(cy)).toContain(cyRun);
  });

  it("uses the viewed user's workspaces in a view of a user's display", async () => {
    expect((await call(admin, "POST", "/api/admin/view-as", { userId: ann.user.id })).status).toBe(200);
    try {
      const as = `?as=${ann.user.id}`;
      const got = await runIds(admin, `/api/runs${as}`);
      expect(got).toContain(ids.annA);
      expect(got).not.toContain(ids.annB);
      expect((await call(admin, "GET", `/api/runs/${ids.annB}${as}`)).status).toBe(404);
      expect((await call(admin, "GET", `/api/refinement/backlog?repo=acme/moved&as=${ann.user.id}`)).status).toBe(403);
    } finally {
      expect((await call(admin, "DELETE", "/api/admin/view-as")).status).toBe(200);
    }
  });

  it("leaves an admin install-wide, and the admin-only routes unchanged", async () => {
    expect((await call(admin, "GET", `/api/runs/${ids.annB}`)).status).toBe(200);
    expect((await call(admin, "GET", `/api/runs/${ids.bobB}`)).status).toBe(200);
    const all = (await call(admin, "GET", "/api/admin/repos")).text;
    for (const name of ["acme/app", "acme/moved", "other/thing"]) expect(all).toContain(name);
    for (const path of ["board", "next", "your-turn", "run-owners", "stats"]) expect((await call(ann, "GET", `/api/${path}`)).status, path).toBe(403);
  });
});
