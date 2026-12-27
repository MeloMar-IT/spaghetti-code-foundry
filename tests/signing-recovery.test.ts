// test-budget: every case starts a child process (tsx) that stops itself between two writes; a real stop cannot be faked
// Restart recovery of the signing settings (#1818): a process stopped between the writes of one save, and a copy of the
// unfinished change through a real export and import. The child is the one of tests/sonar-hold-recovery.test.ts.
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRepo, getRepo, recoverRepoSigning, setRepoSettings } from "../src/auth/repos.js";
import { signingPath, signingPendingPath } from "../src/auth/signing-settings.js";
import { sonarHoldPath } from "../src/auth/sonar-switch.js";
import { writeBundle } from "../src/data/bundle.js";
import { importBundle } from "../src/data/import.js";
import { DEFAULT_SELECTION } from "../src/data/selection.js";
import { addCredential } from "../src/credentials/store.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const ANN = "11111111-1111-4111-8111-111111111111";
const OK = { ownerOk: () => true };

let home: string;
let saved: string | undefined;
let kc: FakeKeychain;

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "signing-recovery-")));
  process.env.FACTORY_HOME = home;
  kc = fakeKeychain();
});
afterEach(() => {
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

// a signer key built at run time: type, and a blob of the length-prefixed type and a 32-byte key
const signer = (): string => {
  const x = Buffer.from(String(generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x), "base64url");
  const str = (b: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
  return `ssh-ed25519 ${Buffer.concat([str(Buffer.from("ssh-ed25519")), str(x)]).toString("base64")}`;
};
const sshKey = () => addCredential({ userId: ANN, type: "ssh-key", name: "signing", secret: generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }) as string }, OK).id;
const holdFile = () => (JSON.parse(readFileSync(sonarHoldPath(), "utf8")) as { on: string[] }).on;

/** A repository with signing turned on (and, with `hold`, the release hold). */
function signedRepo(hold = false) {
  const id = addRepo(ANN, "acme/widgets", OK).id;
  const key = sshKey();
  const key1 = signer();
  const on = { signing_key: key, require_signed: true as const, signers: [key1] };
  setRepoSettings(id, { ...on, ...(hold ? { sonar_draft: "on" } : {}) });
  return { id, key, on: { ...on, ...(hold ? { sonar_draft: "on" as const } : {}) } };
}

/** Runs the save in a child that stops itself right after the rename onto `fileName`; never waits for ever. */
async function stopDuring(id: string, fileName: string, settings: Record<string, unknown>): Promise<{ signal: NodeJS.Signals | null; output: string }> {
  const child = spawn(process.execPath, ["--import", "tsx", resolve("tests/fixtures/sonar-hold-stop.ts"), id, fileName, "1", JSON.stringify(settings)], {
    env: { ...process.env, FACTORY_HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise((done, fail) => {
      timer = setTimeout(() => fail(new Error(`the child did not stop in time: ${output}`)), 30_000);
      child.once("error", fail);
      child.once("close", (_code, signal) => done({ signal, output }));
    });
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
  }
}

describe("a process stopped between the writes of the signing settings", () => {
  it("after repo-signing.json: a stopped disable is undone, signing stays on", async () => {
    const { id, on } = signedRepo();
    expect(await stopDuring(id, "repo-signing.json", { mainBranch: "dev" })).toEqual({ signal: "SIGKILL", output: "" });
    expect(existsSync(signingPendingPath())).toBe(true);
    expect(getRepo(id)?.settings).toEqual(on);
    expect(existsSync(signingPendingPath())).toBe(false);
    expect(JSON.parse(readFileSync(signingPath(), "utf8")).repos[id]).toEqual(on);
    // the next save works as usual
    setRepoSettings(id, { mainBranch: "dev" });
    expect(getRepo(id)?.settings).toEqual({ mainBranch: "dev" });
  }, 40_000);

  it("after repos.json: the first read finishes turning signing on", async () => {
    const id = addRepo(ANN, "acme/widgets", OK).id;
    const key = sshKey();
    const first = signer();
    expect(await stopDuring(id, "repos.json", { mainBranch: "dev", signing_key: key, require_signed: true, signers: [first] })).toEqual({ signal: "SIGKILL", output: "" });
    expect(existsSync(signingPendingPath())).toBe(true);
    expect(getRepo(id)?.settings).toEqual({ mainBranch: "dev", signing_key: key, require_signed: true, signers: [first] });
    expect(recoverRepoSigning()).toBe("none");
    expect(existsSync(signingPendingPath())).toBe(false);
  }, 40_000);

  it("with the hold changing in the same save: one record settles both files, undone after the signing write", async () => {
    const { id, on } = signedRepo(true);
    expect(await stopDuring(id, "repo-signing.json", { mainBranch: "dev" })).toEqual({ signal: "SIGKILL", output: "" });
    expect(getRepo(id)?.settings).toEqual(on);
    expect(holdFile()).toEqual([id]);
    expect(existsSync(signingPendingPath())).toBe(false);
  }, 40_000);

  it("with the hold changing in the same save: finished after repos.json", async () => {
    const { id } = signedRepo(true);
    expect(await stopDuring(id, "repos.json", { mainBranch: "dev" })).toEqual({ signal: "SIGKILL", output: "" });
    expect(getRepo(id)?.settings).toEqual({ mainBranch: "dev" });
    expect(holdFile()).toEqual([]);
    expect(existsSync(signingPendingPath())).toBe(false);
  }, 40_000);
});

describe("an unfinished change that is copied", () => {
  /** Exports the data folder as another folder than the running one, so the export settles nothing, and imports it. */
  async function exportAndImport(state = true): Promise<string> {
    const root = mkdtempSync(join(tmpdir(), "signing-copy-"));
    const target = join(root, ".spaghetti-code-foundry");
    const out = join(root, "bundle.tar");
    process.env.FACTORY_HOME = join(root, "elsewhere");
    try {
      await writeBundle({ home, out, selection: { ...DEFAULT_SELECTION, state }, stateIncluded: state, now: Date.now(), foundry: { version: "1.2.3", commit: null }, host: "box" });
      await importBundle({ bundle: out, home: target, userHome: root, version: "1.2.3" });
    } finally {
      process.env.FACTORY_HOME = home;
    }
    return target;
  }

  it("a recovery killed after it narrowed the signers never brings the removed one back, here or in a bundle without state (#1826)", async () => {
    const { id, on } = signedRepo();
    const [a, removed] = [on.signers[0]!, signer()];
    const entry = (signers: string[]) => ({ [id]: { ...on, signers } });
    // the file is a third state, and repos.json is the one from before the save that removed a signer
    writeFileSync(signingPath(), JSON.stringify({ version: 1, repos: entry([a, signer()]) }));
    const repos = join(home, "repos.json");
    const st = statSync(repos);
    const reposBefore = createHash("sha256").update(readFileSync(repos)).digest("hex");
    writeFileSync(signingPendingPath(), JSON.stringify({ version: 1, before: entry([a, removed]), after: entry([a]), reposBefore, reposAfter: "2".repeat(64), reposFileBefore: `${st.ino}:${st.size}:${st.mtimeMs}` }));
    // the save of the child settles the record first, and the child dies right after that write of the signing file
    expect((await stopDuring(id, "repo-signing.json", { mainBranch: "dev" })).signal).toBe("SIGKILL");
    expect(existsSync(signingPendingPath())).toBe(true);
    const target = await exportAndImport(false);
    try {
      expect(readdirSync(target)).not.toContain("repo-signing.pending.json");
      expect(JSON.parse(readFileSync(join(target, "repo-signing.json"), "utf8")).repos).toEqual(entry([a]));
    } finally {
      rmSync(join(target, ".."), { recursive: true, force: true });
    }
    expect(recoverRepoSigning()).toBe("left");
    expect(getRepo(id)?.settings).toEqual({ ...on, signers: [a] });
    expect(readdirSync(home).filter((n) => n.startsWith("repo-signing.unresolved."))).toHaveLength(1);
  }, 60_000);

  it("an interrupted disable is not applied as off through a real export and import", async () => {
    const { id, on } = signedRepo(true);
    expect(await stopDuring(id, "repo-signing.json", { mainBranch: "dev" })).toEqual({ signal: "SIGKILL", output: "" });
    expect(existsSync(signingPendingPath())).toBe(true);
    const target = await exportAndImport();
    try {
      expect(existsSync(join(target, "repo-signing.pending.json"))).toBe(false);
      expect(readdirSync(target).filter((n) => n.startsWith("repo-signing.unresolved."))).toEqual([]);
      process.env.FACTORY_HOME = target;
      try {
        expect(getRepo(id)?.settings).toEqual(on);
        expect(holdFile()).toEqual([id]);
      } finally {
        process.env.FACTORY_HOME = home;
      }
    } finally {
      rmSync(join(target, ".."), { recursive: true, force: true });
    }
  }, 60_000);
});
