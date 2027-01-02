import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContractFailure } from "../work-sources/contract-suite.js";
import type { CodePlatformContractSubject } from "./contract-suite.js";
import type { CodePlatform } from "./contract.js";
import { checkRelease, checkReleaseList, checkTag, checkAsset, releasesProblem, sameCommit } from "./releases.js";
import type { Checked, CodePlatformReleases, PlatformRelease } from "./releases.js";

/**
 * The six release cases of the code platform contract suite (#2203). They run only when the platform has a `releases` group: without
 * one, each case passes without a call. The cases make releases, tags and a small file, so they need a disposable repository.
 * This file imports only types from contract-suite.ts and contract.ts (no import cycle at run time).
 */

/** What a release case needs from the suite's run. */
export interface ReleaseCaseRun {
  fail(message: string): ContractFailure;
  within(what: string, work: (signal: AbortSignal) => unknown): Promise<unknown>;
  current(): CodePlatform;
}

const q = (...a: string[]): string => a.map((x) => JSON.stringify(x)).join(", ");

/** The group, or undefined when the platform has none (the case passes). A malformed group is a failure. */
function given(r: ReleaseCaseRun): Readonly<CodePlatformReleases> | undefined {
  const g = r.current().releases;
  if (g === undefined) return undefined;
  const problem = releasesProblem(g);
  if (problem) throw r.fail(problem);
  return g;
}

/** The value of a checked answer, or a failure that names the call and says why (in our words, never the platform's). */
function valid<T>(r: ReleaseCaseRun, call: string, c: Checked<T>): T {
  if ("problem" in c) throw r.fail(`${call} answered ${c.problem}`);
  return c.value;
}

async function expectNothing(r: ReleaseCaseRun, call: string, v: unknown): Promise<void> {
  if (v !== undefined) throw r.fail(`${call} answered something, not nothing`);
}

function need(r: ReleaseCaseRun, s: CodePlatformContractSubject): { tag: string; commit: string } {
  if (s.releaseTag === undefined) throw r.fail("releaseTag is needed when the platform has releases");
  if (s.headCommit === undefined) throw r.fail("headCommit is needed when the platform has releases");
  return { tag: s.releaseTag, commit: s.headCommit };
}

async function draft(r: ReleaseCaseRun, g: Readonly<CodePlatformReleases>, repo: string, tag: string, commit: string, suffix: string): Promise<PlatformRelease> {
  const name = `${tag}${suffix}`;
  const call = `releases.createDraft(${q(repo, name)})`;
  const made = valid(r, call, checkRelease(await r.within(call, (sig) => g.createDraft(repo, { tag: name, body: "scf contract: notes", prerelease: false, commit }, sig))));
  if (!made.draft) throw r.fail(`${call} answered a release that is not a draft`);
  if (made.tag !== name) throw r.fail(`${call} answered another tag than the one asked`);
  return made;
}

async function read(r: ReleaseCaseRun, g: Readonly<CodePlatformReleases>, repo: string, id: string): Promise<PlatformRelease | null> {
  const call = `releases.get(${q(repo, id)})`;
  const v = await r.within(call, (sig) => g.get(repo, id, sig));
  return v === null ? null : valid(r, call, checkRelease(v));
}

async function removeIt(r: ReleaseCaseRun, g: Readonly<CodePlatformReleases>, repo: string, id: string): Promise<void> {
  const call = `releases.remove(${q(repo, id)})`;
  await expectNothing(r, call, await r.within(call, (sig) => g.remove(repo, id, sig)));
}

export const RELEASE_CASES: readonly { name: string; run: (r: ReleaseCaseRun, s: CodePlatformContractSubject) => Promise<void> }[] = [
  {
    name: "makes a draft release, reads it, lists it and changes its notes",
    run: async (r, s) => {
      const g = given(r);
      if (!g) return;
      const { tag, commit } = need(r, s);
      const made = await draft(r, g, s.repo, tag, commit, "");
      const got = await read(r, g, s.repo, made.id);
      if (!got || got.id !== made.id || !got.draft) throw r.fail(`releases.get(${q(s.repo, made.id)}) did not answer the draft that was made`);
      const listCall = `releases.list(${q(s.repo)})`;
      const all = valid(r, listCall, checkReleaseList(await r.within(listCall, (sig) => g.list(s.repo, sig))));
      if (!all.some((x) => x.id === made.id)) throw r.fail(`${listCall} did not list the draft that was made`);
      const notes = `releases.updateNotes(${q(s.repo, made.id)})`;
      await expectNothing(r, notes, await r.within(notes, (sig) => g.updateNotes(s.repo, made.id, "scf contract: new notes", sig)));
      const changed = await read(r, g, s.repo, made.id);
      if (changed?.body !== "scf contract: new notes") throw r.fail(`releases.get(${q(s.repo, made.id)}) did not answer the new notes`);
      await removeIt(r, g, s.repo, made.id);
    },
  },
  {
    name: "publishes a draft, and latest answers it",
    run: async (r, s) => {
      const g = given(r);
      if (!g) return;
      const { tag, commit } = need(r, s);
      const made = await draft(r, g, s.repo, tag, commit, "-publish");
      const call = `releases.publish(${q(s.repo, made.id)})`;
      const out = valid(r, call, checkRelease(await r.within(call, (sig) => g.publish(s.repo, made.id, sig))));
      if (out.id !== made.id) throw r.fail(`${call} answered another release than the one asked`);
      if (out.draft) throw r.fail(`${call} answered a release that is still a draft`);
      const latestCall = `releases.latest(${q(s.repo)})`;
      const v = await r.within(latestCall, (sig) => g.latest(s.repo, sig));
      const latest = v === null ? null : valid(r, latestCall, checkRelease(v));
      if (!latest || latest.id !== made.id) throw r.fail(`${latestCall} did not answer the release that was published`);
      if (latest.draft) throw r.fail(`${latestCall} answered a draft, not a published release`);
      await removeIt(r, g, s.repo, made.id);
    },
  },
  {
    name: "uploads a file to a draft and removes it",
    run: async (r, s) => {
      const g = given(r);
      if (!g) return;
      const { tag, commit } = need(r, s);
      const dir = await mkdtemp(join(tmpdir(), "scf-contract-"));
      try {
        const file = join(dir, "scf-contract.txt");
        await writeFile(file, "scf contract: a file\n");
        const made = await draft(r, g, s.repo, tag, commit, "-file");
        const up = `releases.uploadAsset(${q(s.repo, made.id)})`;
        const asset = valid(r, up, checkAsset(await r.within(up, (sig) => g.uploadAsset(s.repo, made.id, { name: "scf-contract.txt", file }, sig))));
        if (asset.name !== "scf-contract.txt") throw r.fail(`${up} answered another asset name than the one asked`);
        const withFile = await read(r, g, s.repo, made.id);
        if (!withFile?.assets.some((a) => a.id === asset.id)) throw r.fail(`releases.get(${q(s.repo, made.id)}) did not list the asset that was uploaded`);
        const rm1 = `releases.removeAsset(${q(s.repo, made.id, asset.id)})`;
        await expectNothing(r, rm1, await r.within(rm1, (sig) => g.removeAsset(s.repo, made.id, asset.id, sig)));
        const without = await read(r, g, s.repo, made.id);
        if (without?.assets.some((a) => a.id === asset.id)) throw r.fail(`releases.get(${q(s.repo, made.id)}) still lists the asset that was removed`);
        await removeIt(r, g, s.repo, made.id);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  },
  {
    name: "removes a release; it is then not found or listed",
    run: async (r, s) => {
      const g = given(r);
      if (!g) return;
      const { tag, commit } = need(r, s);
      const made = await draft(r, g, s.repo, tag, commit, "-remove");
      await removeIt(r, g, s.repo, made.id);
      if ((await read(r, g, s.repo, made.id)) !== null) throw r.fail(`releases.get(${q(s.repo, made.id)}) still answered a release that was removed`);
      const listCall = `releases.list(${q(s.repo)})`;
      const all = valid(r, listCall, checkReleaseList(await r.within(listCall, (sig) => g.list(s.repo, sig))));
      if (all.some((x) => x.id === made.id)) throw r.fail(`${listCall} still listed a release that was removed`);
    },
  },
  {
    name: "makes a tag and reads its commit",
    run: async (r, s) => {
      const g = given(r);
      if (!g) return;
      const { tag, commit } = need(r, s);
      const name = `${tag}-tag`;
      const make = `releases.createTag(${q(s.repo, name)})`;
      const made = valid(r, make, checkTag(await r.within(make, (sig) => g.createTag(s.repo, { name, commit, message: "scf contract: a tag" }, sig))));
      if (made.name !== name) throw r.fail(`${make} answered another tag than the one asked`);
      if (!sameCommit(made.commit, commit)) throw r.fail(`${make} answered another commit than the one asked`);
      const ref = `releases.tagRef(${q(s.repo, name)})`;
      const v = await r.within(ref, (sig) => g.tagRef(s.repo, name, sig));
      const got = v === null ? null : valid(r, ref, checkTag(v));
      if (!got) throw r.fail(`${ref} answered null for a tag that was made`);
      if (got.name !== name || !sameCommit(got.commit, commit)) throw r.fail(`${ref} did not answer the tag that was made`);
    },
  },
  {
    name: "answers null for a release and a tag that are not there",
    run: async (r, s) => {
      const g = given(r);
      if (!g) return;
      need(r, s);
      const id = "scf-contract-no-such-release";
      if ((await read(r, g, s.repo, id)) !== null) throw r.fail(`releases.get(${q(s.repo, id)}) answered a release that is not there`);
      const name = "scf-contract-no-such-tag";
      const ref = `releases.tagRef(${q(s.repo, name)})`;
      const v = await r.within(ref, (sig) => g.tagRef(s.repo, name, sig));
      if (v !== null) throw r.fail(`${ref} answered something, not null, for a tag that is not there`);
    },
  },
];
