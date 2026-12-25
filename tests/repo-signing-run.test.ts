// test-budget: each case runs a real flow with real git and ssh-keygen (a few seconds in all)
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addRepo, setRepoSettings } from "../src/auth/repos.js";
import { createUser } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { addCredential, removeCredential } from "../src/credentials/store.js";
import { signInDir } from "../src/engine/repo-access.js";
import { SIGNING_KEY_LOCKED, SIGNING_KEY_MISSING, SIGNING_NO_RECORD, SIGNING_CONTAINER } from "../src/engine/repo-signing.js";
import { runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";

const KEYGEN = "/usr/bin/ssh-keygen";
const gitMinor = (() => {
  const m = /git version (\d+)\.(\d+)/.exec(spawnSync("git", ["--version"], { encoding: "utf8" }).stdout ?? "");
  return m ? Number.parseInt(m[1]!, 10) * 1000 + Number.parseInt(m[2]!, 10) : 0;
})();
const CAN_SIGN = existsSync(KEYGEN) && gitMinor >= 2034;

let keys: string;
const makeKey = (name: string, passphrase: string): string => {
  const file = join(keys, name);
  const r = spawnSync(KEYGEN, ["-q", "-t", "ed25519", "-N", passphrase, "-C", "test", "-f", file], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("ssh-keygen failed");
  return readFileSync(file, "utf8");
};
let openKey = "";
let lockedKey = "";
beforeAll(() => {
  if (!CAN_SIGN) return;
  keys = mkdtempSync(join(tmpdir(), "scf-sign-keys-"));
  openKey = makeKey("open", "");
  lockedKey = makeKey("locked", "not-a-real-passphrase");
});
afterAll(() => {
  if (keys) rmSync(keys, { recursive: true, force: true });
});

let gh: ReturnType<typeof fakeGithub>;
let kc: FakeKeychain;
let user: { id: string };
let admin: { id: string };

beforeEach(async () => {
  gh = fakeGithub();
  process.env.FACTORY_HOME = join(gh.tmp, "home");
  mkdirSync(process.env.FACTORY_HOME, { recursive: true });
  kc = fakeKeychain();
  admin = await createUser({ name: "Admin", email: "admin@example.com", password: TEST_PASSWORD, role: "admin" });
  user = await createUser({ name: "User", email: "user@example.com", password: TEST_PASSWORD, role: "user" });
});
afterEach(() => {
  kc.remove();
  gh.restore();
});

/** A record of acme/app for the owner, signing with the given key text. */
const signingRepo = (owner: { id: string }, secret: string) => {
  const cred = addCredential({ userId: owner.id, type: "ssh-key", name: "signing", secret });
  const repo = addRepo(owner.id, { url: "https://github.com/acme/app", method: "none" });
  setRepoSettings(repo.id, { signing_key: cred.id });
  return cred;
};

const runs = () => join(gh.tmp, "runs");
const plain = (id: string, run: string) => `  - id: ${id}\n    type: shell\n    run: ${JSON.stringify(run)}\n`;
const signed = (id: string, run: string) => `  - id: ${id}\n    type: shell\n    sign: true\n    run: ${JSON.stringify(run)}\n`;
const mini = (...steps: string[]) => parseFlow(`name: mini\nworkspace: empty\nvars: { github_repo: acme/app }\nsteps:\n${steps.join("")}`, "probe.yaml");
const go = (flow: ReturnType<typeof mini>, extra: { owner?: string | undefined } = {}) =>
  runFlow(flow, { task: "idea", repo: gh.tmp, runsDir: runs(), claudeBin, vars: { github_repo: "acme/app" }, config: ConfigSchema.parse({ protected_branches: [] }), owner: user.id, ...extra });
const out = (s: { history: { id: string; output: string }[] }, id: string) => (s.history.find((h) => h.id === id)?.output ?? "").trim();
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
const keyLines = (pem: string) => pem.split("\n").filter((l) => l.length >= 8 && !l.startsWith("-----"));
const ID = ["-c user.name=t", "-c user.email=t@example.invalid"].join(" ");

const SIGN_SCRIPT = (run: string) =>
  [
    "git init -q .",
    `git config core.fsmonitor 'touch ${run}/fsmonitor-ran'`,
    `printf '#!/bin/sh\\ntouch ${run}/prog-ran\\nexit 1\\n' > ${run}/prog && chmod +x ${run}/prog`,
    `git config gpg.ssh.program '${run}/prog'`,
    "mkdir -p .git/hooks",
    `printf '#!/bin/sh\\ntouch ${run}/hook-ran\\n' > .git/hooks/post-commit && chmod +x .git/hooks/post-commit`,
    `git ${ID} commit -q --allow-empty -m signed`,
    `git ${ID} tag -a -m v v1`,
    "git verify-commit HEAD 2>&1",
    "git verify-tag v1 2>&1",
    `if [ ! -e ${run}/fsmonitor-ran ] && [ ! -e ${run}/hook-ran ] && [ ! -e ${run}/prog-ran ]; then echo markers-none; fi`,
    'cat "$(git config user.signingKey)"',
  ].join("\n");

describe.skipIf(!CAN_SIGN)("a step with sign: true", () => {
  it("signs its commit and tag, hides the key, leaves nothing, and a plain step after it gets nothing", async () => {
    signingRepo(user, openKey);
    const s = await go(mini(signed("a", SIGN_SCRIPT("{{run.dir}}")), plain("b", `echo "signing=\${FACTORY_SIGNING:-none}"; git cat-file commit HEAD | grep -c gpgsig; git ${ID} -c core.fsmonitor=false -c core.hooksPath=/dev/null commit -q --allow-empty -m plain; git cat-file commit HEAD | grep -c gpgsig || true`)));
    expect(s.status).toBe("succeeded");
    const a = out(s, "a");
    expect(a.match(/Good "git" signature/g)).toHaveLength(2);
    for (const line of keyLines(openKey)) expect(a).not.toContain(line);
    expect(a).toContain("markers-none"); // the repository's fsmonitor, ssh program and post-commit hook did not run in the sign step
    expect(existsSync(signInDir(s.runDir))).toBe(false);
    for (const f of files(s.runDir)) for (const line of keyLines(openKey)) expect(readFileSync(f, "utf8")).not.toContain(line);
    // the plain step: no switch, and its new commit has no signature (the first count is of the signed commit)
    expect(out(s, "b").split("\n")).toEqual(["signing=none", "1", "0"]);
  });

  it("gives FACTORY_REQUIRE_SIGNED only to a sign step of a repository that requires signed commits, even when the server has it set (#1820)", async () => {
    const cred = addCredential({ userId: user.id, type: "ssh-key", name: "signing", secret: openKey });
    const repo = addRepo(user.id, { url: "https://github.com/acme/app", method: "none" });
    setRepoSettings(repo.id, { signing_key: cred.id, require_signed: true });
    const show = 'echo "f=${FACTORY_REQUIRE_SIGNED:-none} s=${SCF_REQUIRE_SIGNED:-none}"';
    process.env.FACTORY_REQUIRE_SIGNED = "yes";
    process.env.SCF_REQUIRE_SIGNED = "yes";
    try {
      const s = await go(mini(signed("a", show), plain("b", show)));
      expect(s.status).toBe("succeeded");
      expect(out(s, "a")).toBe("f=yes s=yes");
      expect(out(s, "b")).toBe("f=none s=none");
    } finally {
      delete process.env.FACTORY_REQUIRE_SIGNED;
      delete process.env.SCF_REQUIRE_SIGNED;
    }
    // Without the setting a sign step does not have it, whatever the server has.
    setRepoSettings(repo.id, { signing_key: cred.id });
    const plainRun = await go(mini(signed("a", show)));
    expect(out(plainRun, "a")).toBe("f=none s=none");
  });

  /** Runs the flow; the caller asserts the refusal. The script would touch `ran`, which must never exist. */
  const refusedRun = async (extra: { owner?: string | undefined } = {}, flow = mini(signed("a", "touch {{run.dir}}/ran"))) => {
    const s = await go(flow, extra);
    return { s, error: s.history.find((h) => h.id === "a")?.error ?? "", ran: existsSync(join(s.runDir, "ran")), left: existsSync(signInDir(s.runDir)) };
  };

  it("stops before the script when the key credential is gone", async () => {
    const cred = signingRepo(user, openKey);
    removeCredential(user.id, cred.id);
    const { s, error, ran, left } = await refusedRun();
    expect(s.status).toBe("failed");
    expect(error).toContain(SIGNING_KEY_MISSING);
    expect(ran).toBe(false);
    expect(left).toBe(false);
  });

  it("stops before the script when the key has a passphrase", async () => {
    signingRepo(user, lockedKey);
    const { s, error, ran, left } = await refusedRun();
    expect(s.status).toBe("failed");
    expect(error).toContain(SIGNING_KEY_LOCKED);
    expect(ran).toBe(false);
    expect(left).toBe(false);
  });

  it("stops before the script when the owner has no record of the repository", async () => {
    signingRepo(admin, openKey);
    const { s, error, ran, left } = await refusedRun();
    expect(s.status).toBe("failed");
    expect(error).toContain(SIGNING_NO_RECORD);
    expect(ran).toBe(false);
    expect(left).toBe(false);
  });

  it("refuses a Docker image (a stored flow that the schema would refuse) before any key is written", async () => {
    signingRepo(user, openKey);
    const flow = mini(signed("a", "touch {{run.dir}}/ran"));
    const step = flow.steps[0];
    if (step?.type !== "shell") throw new Error("a shell step was expected");
    step.sandbox = true;
    flow.sandbox.docker_image = "example.invalid/image:1";
    const { s, error, ran, left } = await refusedRun({}, flow);
    expect(s.status).toBe("failed");
    expect(error).toContain(SIGNING_CONTAINER);
    expect(ran).toBe(false);
    expect(left).toBe(false);
  });

  it("removes the key when the step times out, and an on_failure step sees no key", async () => {
    signingRepo(user, openKey);
    const failing = `  - id: a\n    type: shell\n    sign: true\n    timeout_sec: 1\n    on_failure: b\n    run: "sleep 30"\n`;
    const after = `  - id: b\n    type: shell\n    run: ${JSON.stringify(`if [ -e "{{run.dir}}/sign-in/sign/key" ]; then echo key-left; else echo key-gone; fi`)}\n`;
    const s = await go(mini(failing, after));
    expect(out(s, "b")).toBe("key-gone");
    expect(existsSync(signInDir(s.runDir))).toBe(false);
    for (const f of files(s.runDir)) for (const line of keyLines(openKey)) expect(readFileSync(f, "utf8")).not.toContain(line);
  });

  it("is plain and unsigned when the repository has no signing key", async () => {
    addRepo(user.id, { url: "https://github.com/acme/app", method: "none" });
    const s = await go(mini(signed("a", `echo "signing=\${FACTORY_SIGNING:-none}"`)));
    expect(s.status).toBe("succeeded");
    expect(out(s, "a")).toBe("signing=none");
  });
});
