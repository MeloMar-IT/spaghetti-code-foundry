import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { storeFor } from "../src/stories/store.js";
import { fakeGithub } from "./helpers/fake-github.js";
import { type BranchSeed, describeStoreContract, type StoreSubject } from "./store-contract.js";

// test-budget: about 35 cases, each one or more real fake-gh calls (a shell and node process per call); the same file ran in 8 s in an earlier
// run and in 19-22 s later on this machine, so its time is the process starts, not one slow case. Splitting it would not remove them.
// The store contract (tests/store-contract.ts) against GitHubStore and the fake gh. FAKE_GH_CONTRACT=1 makes the fake gh say "not found" for a
// story that does not exist and keep the state of the pull requests (see the header of tests/fixtures/fake-gh.sh). The history of the
// branches comes from one bare git repository per file that the fake gh reads (FAKE_GH_COMPARE_GIT). Only the change-request cases
// make branches, and each one makes the branches it uses, so the other cases start no git process. The fake gh has to read real history.

const R = "o/r";
const GIT_LIMIT_MS = 30_000;
const SWITCHES = ["FAKE_GH_STORIES", "FAKE_GH_COMMENTS_FROM_LOG", "FAKE_GH_JQ", "FAKE_GH_CONTRACT", "FAKE_GH_COMPARE_GIT"];
let fake: ReturnType<typeof fakeGithub>;
let work = "";
let branchRepo = "";
let count = 0;

beforeAll(() => {
  fake = fakeGithub();
  work = mkdtempSync(join(tmpdir(), "scf-github-contract-"));
  branchRepo = join(work, "branches.git");
  execFileSync("git", ["init", "-q", "--bare", branchRepo], { timeout: GIT_LIMIT_MS });
  // The helper only puts the fake on PATH; an inherited FACTORY_GH_BIN would win over it.
  process.env.FACTORY_GH_BIN = resolve("tests/fixtures/fake-gh.sh");
});
afterAll(() => {
  fake.restore();
  rmSync(work, { recursive: true, force: true });
});
afterEach(() => {
  for (const k of SWITCHES) delete process.env[k];
});

/** Branches in a bare repository: commits with the empty tree, so only the history matters. */
function seedIn(repo: string): BranchSeed {
  const git = (args: string[], input?: string): string =>
    execFileSync("git", ["--git-dir", repo, ...args], { encoding: "utf8", input, timeout: GIT_LIMIT_MS, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  const tree = git(["hash-object", "-t", "tree", "-w", "--stdin"], "");
  return {
    branch(name, from) {
      // A counter in the message keeps two commits made in the same second apart.
      const sha = git(["commit-tree", tree, ...(from === undefined ? [] : ["-p", from.length === 40 && /^[0-9a-f]+$/.test(from) ? from : git(["rev-parse", `refs/heads/${from}`])]), "-m", `${name} ${++count}`]);
      git(["update-ref", `refs/heads/${name}`, sha]);
      return sha;
    },
    fastForward(base, head) {
      git(["update-ref", `refs/heads/${base}`, git(["rev-parse", `refs/heads/${head}`])]);
    },
  };
}

/** A clean fake gh and a store of the repository, with `contract` on or off. */
function subject(contract = true): StoreSubject {
  const log = join(fake.tmp, "gh.log");
  fake.setBugIssues([]);
  writeFileSync(log, "");
  for (const suffix of [".comments", ".graphql", ".prs.json", ".pulls.json", ".bodies.json", ".pr", ".closed", ".prclosed"]) rmSync(log + suffix, { force: true });
  process.env.FAKE_GH_STORIES = "1";
  process.env.FAKE_GH_COMMENTS_FROM_LOG = "1";
  process.env.FAKE_GH_JQ = "1";
  process.env.FAKE_GH_COMPARE_GIT = branchRepo;
  if (contract) process.env.FAKE_GH_CONTRACT = "1";
  else delete process.env.FAKE_GH_CONTRACT;
  return { store: storeFor(R), login: "foundry-owner", branches: seedIn(branchRepo) };
}

describeStoreContract("GitHubStore", () => subject(), { texts: spawnSync("jq", ["--version"], { timeout: 10_000 }).status === 0 });

describe("the fake gh without FAKE_GH_CONTRACT", () => {
  it("answers as it always did for a story that is not there", async () => {
    const { store } = subject(false);
    expect(await store.stateAndLabels(555)).toEqual({ state: "OPEN", labels: [] });
  });

  it("refuses it with the switch", async () => {
    const { store } = subject();
    await expect(store.stateAndLabels(555)).rejects.toBeInstanceOf(Error);
  });

  it("keeps the state of a pull request only with the switch", async () => {
    for (const [contract, want] of [[true, ["open", "merged"]], [false, ["gone", "gone"]]] as const) {
      const { store } = subject(contract);
      const n = Number(/\/pull\/(\d+)$/.exec(await store.openChange({ head: "feat", base: "main", title: "T", body: "B" }))?.[1]);
      const seen = [await store.changeState(n)];
      await store.mergeChange(n);
      seen.push(await store.changeState(n));
      expect(seen, `contract ${contract}`).toEqual(want);
      const prs = JSON.parse(readFileSync(join(fake.tmp, "gh.log.prs.json"), "utf8")) as { state: string }[];
      expect(prs.map((p) => p.state), `prs.json with contract ${contract}`).toEqual([contract ? "MERGED" : "OPEN"]);
    }
  });

  it("leaves no pull request file behind between two subjects", () => {
    subject();
    expect(existsSync(join(fake.tmp, "gh.log.prs.json"))).toBe(false);
  });
});
