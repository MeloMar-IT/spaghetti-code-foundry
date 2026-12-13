import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { compareCodeUnits } from "../code-unit-order.js";
import { accountingRunsDirs, runsArchiveDir } from "../engine/state.js";
import { IMAGE_VERSION_RE, imageRmArgs, imageTagArgs, runImageListArgs } from "./args.js";
import type { DockerCall } from "./network.js";
import { IMAGE_ID_RE } from "./requests.js";
import { localRunImage, readKeptVersion, runImageRecord } from "./run-image.js";

/**
 * The cleanup of old local run images (#1463). Several installs on one computer share `scf-run:<version>`, and none of them can
 * read the runs of another. So each install puts a claim tag, `scf-run-claim:<version>_<install>`, on the images it uses: its own
 * version, the one an update replaced, and those that its runs hold. It only ever removes an image that it claimed itself and that
 * no other install claims. Among its own, it keeps its own version, the two before it (a way back), every newer version, and every
 * image that a run which can still be resumed has stored. Nothing is removed with force, so Docker refuses an image in use.
 */

const LIST_MS = 30_000;
const RM_MS = 60_000;
/** How many versions below its own the service keeps, for a way back. */
export const KEPT_BELOW = 2;
const LINE_RE = /^scf-run:(\S{1,60}) (sha256:[a-f0-9]{64})$/;
const MAX_ERROR_CHARS = 200;
/** The version has no `_`, so the first one ends it. */
const CLAIM_RE = /^scf-run-claim:([^_\s]{1,60})_([a-z0-9-]{1,32}) (sha256:[a-f0-9]{64})$/;

/** The part of an install id that names its claims: safe in a tag, and long enough to differ between installs. */
export const claimName = (installId: string): string => installId.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 32);
export const claimTag = (version: string, installId: string): string => `scf-run-claim:${version}_${claimName(installId)}`;

export interface RunImageClaim {
  tag: string;
  version: string;
  install: string;
  id: string;
}

/** The claim tags of every install, from the same list as the images. */
export function parseClaimList(stdout: string): RunImageClaim[] {
  const out: RunImageClaim[] = [];
  for (const raw of stdout.split("\n")) {
    const m = CLAIM_RE.exec(raw.trim());
    const [, version, install, id] = m ?? [];
    if (version === undefined || install === undefined || id === undefined || !IMAGE_VERSION_RE.test(version)) continue;
    out.push({ tag: `scf-run-claim:${version}_${install}`, version, install, id });
  }
  return out;
}

export interface LocalRunImage {
  tag: string;
  version: string;
  id: string;
}

/** The lines `scf-run:<version> sha256:<id>` of `docker image ls`. Candidates and every other line are left out. */
export function parseRunImageList(stdout: string): LocalRunImage[] {
  const out: LocalRunImage[] = [];
  for (const raw of stdout.split("\n")) {
    const m = LINE_RE.exec(raw.trim());
    const version = m?.[1];
    const id = m?.[2];
    if (version === undefined || id === undefined || !IMAGE_VERSION_RE.test(version) || version.endsWith("-candidate") || !IMAGE_ID_RE.test(id)) continue;
    out.push({ tag: localRunImage(version), version, id });
  }
  return out;
}

const parts = (v: string): { nums: number[]; suffix: string | undefined } => {
  const dash = v.indexOf("-");
  const core = dash < 0 ? v : v.slice(0, dash);
  return { nums: core.split(".").map((n) => Number.parseInt(n, 10)), suffix: dash < 0 ? undefined : v.slice(dash + 1) };
};

/** Orders versions: numbers of major.minor.patch first, a release above its own prerelease, then the suffix by code unit. */
export function compareImageVersions(a: string, b: string): number {
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  if (x.suffix === y.suffix) return 0;
  if (x.suffix === undefined) return 1;
  if (y.suffix === undefined) return -1;
  return compareCodeUnits(x.suffix, y.suffix);
}

/** The images that nothing needs: not the own version, not a newer one, not the two highest below it, not one that a run holds. */
export function runImagesToRemove(images: readonly LocalRunImage[], o: { own: string; held: ReadonlySet<string>; replaced?: string }): LocalRunImage[] {
  const below = images.filter((i) => i.version !== o.own && compareImageVersions(i.version, o.own) < 0).sort((a, b) => compareImageVersions(b.version, a.version));
  const kept = new Set(below.slice(0, KEPT_BELOW).map((i) => i.tag));
  // the version that the last update replaced: a rollback goes back to it, however many versions lie between (#1463)
  return below.filter((i) => !kept.has(i.tag) && !o.held.has(i.id) && i.version !== o.replaced);
}

/**
 * The ids of the images that runs in the runs folders (not the archive) still need. Stops at the first thing it cannot read:
 * then nothing may be removed, because an unseen run might hold an image.
 */
export function heldRunImages(runsDir: string): { ids: Set<string> } | { unreadable: string } {
  let dirs: string[];
  try {
    const archive = resolve(runsArchiveDir(runsDir));
    dirs = accountingRunsDirs(runsDir).filter((d) => resolve(d) !== archive);
  } catch {
    return { unreadable: "the runs folders" };
  }
  const ids = new Set<string>();
  for (const dir of dirs) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      return { unreadable: "a runs folder" };
    }
    for (const name of names) {
      const r = runImageRecord(join(dir, name));
      if (r === undefined) continue;
      if (r === "unreadable") return { unreadable: `the record of run ${name}` };
      // every run in the runs folders holds its image, whatever its status: a cancelled run can be resumed and a succeeded run can
      // be run again from a step; the image goes when the run is archived or its folder is removed
      if (r.image !== undefined && r.image !== "invalid") ids.add(r.image.id);
    }
  }
  return { ids };
}

const cut = (s: string): string => s.trim().split("\n").pop()?.slice(0, MAX_ERROR_CHARS) ?? "";

export interface ImageSweepDeps {
  call: DockerCall;
  runsDir: string;
  /** Whose claims these are. */
  installId: string;
  /** The version of this service; without it nothing is removed. */
  own: string | undefined;
  log: (line: string) => void;
  /** The last problem that was logged, so that a lasting one is logged once. */
  said?: { note?: string };
}

/** Removes the run images that no run needs. Never throws. */
export async function sweepRunImages(d: ImageSweepDeps): Promise<void> {
  const note = (text: string): void => {
    if (d.said && d.said.note === text) return;
    if (d.said) d.said.note = text;
    d.log(text);
  };
  try {
    if (d.own === undefined) return;
    const list = await d.call(runImageListArgs(), LIST_MS);
    if (list.code !== 0 || list.timedOut) {
      note(`could not list the run images: ${list.timedOut ? "docker did not answer in time" : cut(list.stderr)}`);
      return;
    }
    const images = parseRunImageList(list.stdout);
    const claims = parseClaimList(list.stdout);
    const me = claimName(d.installId);
    const mine = new Map(claims.filter((c) => c.install === me).map((c) => [c.version, c]));
    const replaced = readKeptVersion(dirname(d.runsDir));
    // the records of the runs are read only when an image could be one that a run holds
    const known = (i: LocalRunImage): boolean => i.version === d.own || i.version === replaced || mine.has(i.version);
    const needHeld = images.some((i) => !known(i)) || runImagesToRemove(images.filter((i) => mine.has(i.version)), { own: d.own, held: new Set() }).length > 0;
    const held = needHeld ? heldRunImages(d.runsDir) : { ids: new Set<string>() };
    // claim what this install uses, and move a claim along when a version was built again; this is safe even when a record is unreadable
    const used = (i: LocalRunImage): boolean => known(i) || ("ids" in held && held.ids.has(i.id));
    for (const image of images.filter(used)) {
      if (mine.get(image.version)?.id === image.id) continue;
      const tag = claimTag(image.version, d.installId);
      const r = await d.call(imageTagArgs(image.tag, tag), LIST_MS);
      if (r.code === 0 && !r.timedOut) mine.set(image.version, { tag, version: image.version, install: me, id: image.id });
      else d.log(`could not claim the run image ${image.tag}: ${r.timedOut ? "docker did not answer in time" : cut(r.stderr)}`);
    }
    // only images that this install claimed can go
    const own = images.filter((i) => mine.has(i.version));
    if (runImagesToRemove(own, { own: d.own, held: new Set() }).length === 0) {
      if (d.said) delete d.said.note;
      return;
    }
    if (replaced === "unreadable") {
      note("could not read run-image-keep.json; no run image is removed");
      return;
    }
    if ("unreadable" in held) {
      note(`could not read ${held.unreadable}; no run image is removed`);
      return;
    }
    if (d.said) delete d.said.note;
    for (const image of runImagesToRemove(own, { own: d.own, held: held.ids, ...(replaced ? { replaced } : {}) })) {
      const claim = mine.get(image.version);
      if (claim === undefined) continue;
      // the claim goes first, so that Docker still protects the last tag of an image that a container uses
      const dropped = await d.call(imageRmArgs(claim.tag), RM_MS);
      if (dropped.code !== 0 || dropped.timedOut) {
        d.log(`could not remove the run image ${image.tag}: ${dropped.timedOut ? "docker did not answer in time" : cut(dropped.stderr)}`);
        continue;
      }
      if (claims.some((c) => c.install !== me && (c.id === image.id || c.version === image.version))) continue;
      const r = await d.call(imageRmArgs(image.tag), RM_MS);
      if (r.code === 0 && !r.timedOut) {
        d.log(`removed the run image ${image.tag}: no run needs it`);
        continue;
      }
      d.log(`could not remove the run image ${image.tag}: ${r.timedOut ? "docker did not answer in time" : cut(r.stderr)}`);
      await d.call(imageTagArgs(image.tag, claim.tag), LIST_MS); // claim it again, to try at a later pass
    }
  } catch (e) {
    note(`the run image sweep failed: ${e instanceof Error ? cut(e.message) : "unknown error"}`);
  }
}
