import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { classify, dateStamp, imageTags, moveMain, movePlan, releaseVersions, scanMain, tagsMain } from "../scripts/image-publish.mjs";

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const NOW = new Date("2026-12-14T23:30:00Z");

describe("imageTags", () => {
  it("gives a release X.Y.Z and the moving tag", () => {
    const t = imageTags({ event: "push", ref: "v1.4.2", tags: "", now: NOW });
    expect(t).toEqual({ skip: false, mode: "release", version: "1.4.2", publishTag: "1.4.2", movingTag: "1.4.2-latest", sourceTag: "v1.4.2" });
  });
  it("skips a tag that is not a plain version, and a branch", () => {
    for (const ref of ["v1.4.2-rc1", "main", "", "v1.4"]) {
      const t = imageTags({ event: "push", ref, tags: "", now: NOW });
      expect(t.skip, ref).toBe(true);
      expect("reason" in t && t.reason, ref).toBeTruthy();
    }
  });
  it("gives the weekly run the highest release (numeric order) and a dated tag, never X.Y.Z", () => {
    const t = imageTags({ event: "schedule", ref: "main", tags: "v1.9.0\nv1.10.0\nv1.10.0-rc1\nvx\n", now: NOW });
    expect(t).toEqual({ skip: false, mode: "weekly", version: "1.10.0", publishTag: "1.10.0-20261214", movingTag: "1.10.0-latest", sourceTag: "v1.10.0" });
    expect(t.skip === false && t.publishTag).not.toBe("1.10.0");
  });
  it("treats workflow_dispatch like the schedule", () => {
    const a = imageTags({ event: "workflow_dispatch", ref: "main", tags: "v2.0.1\n", now: NOW });
    const b = imageTags({ event: "schedule", ref: "main", tags: "v2.0.1\n", now: NOW });
    expect(a).toEqual(b);
  });
  it("skips without a release, and for an unknown event", () => {
    expect(imageTags({ event: "schedule", ref: "main", tags: "v1.0\nfoo\n", now: NOW }).skip).toBe(true);
    expect(imageTags({ event: "pull_request", ref: "v1.0.0", tags: "v1.0.0", now: NOW }).skip).toBe(true);
  });
});

describe("classify (registry lookups)", () => {
  it("says yes for a found manifest, whatever the output", () => {
    expect(classify({ code: "0", output: "" })).toBe("yes");
  });
  it("says no only for a confirmed missing manifest", () => {
    expect(classify({ code: "1", output: "ERROR: MANIFEST_UNKNOWN: manifest unknown" })).toBe("no");
    expect(classify({ code: "1", output: "manifest unknown" })).toBe("no");
  });
  it("says error for anything else, so the caller retries and fails closed", () => {
    expect(classify({ code: "1", output: "dial tcp: i/o timeout" })).toBe("error");
    expect(classify({ code: "1", output: "unauthorized: authentication required" })).toBe("error");
    expect(classify({ code: "1", output: "" })).toBe("error");
    expect(classify({ code: undefined, output: "" })).toBe("error");
  });
});

describe("movePlan (moving tag)", () => {
  it("moves a missing moving tag, in both modes", () => {
    expect(movePlan({ mode: "release", publishDigest: "sha256:a", movingDigest: "" })).toBe("move");
    expect(movePlan({ mode: "weekly", publishDigest: "sha256:a", movingDigest: "" })).toBe("move");
  });
  it("keeps a moving tag that already has the published digest", () => {
    expect(movePlan({ mode: "release", publishDigest: "sha256:a", movingDigest: "sha256:a" })).toBe("keep");
  });
  it("lets a weekly run move the tag forward", () => {
    expect(movePlan({ mode: "weekly", publishDigest: "sha256:b", movingDigest: "sha256:a" })).toBe("move");
  });
  it("never moves a newer weekly rebuild back to a release image", () => {
    expect(movePlan({ mode: "release", publishDigest: "sha256:a", movingDigest: "sha256:b" })).toBe("keep");
  });
  it("fails without a publish digest or with an unknown mode", () => {
    expect(movePlan({ mode: "release", publishDigest: "", movingDigest: "" })).toBe("fail");
    expect(movePlan({ mode: "other", publishDigest: "sha256:a", movingDigest: "" })).toBe("fail");
  });
  it("prints the verdict and exits 2 on failure", () => {
    const out: string[] = [];
    const code = moveMain({ env: { MODE: "release", PUBLISH_DIGEST: "", MOVING_DIGEST: "" }, input: "", out: (s) => out.push(s), err: () => {} });
    expect(code).toBe(2);
    expect(out.join("")).toBe("fail\n");
  });
});

describe("release, weekly rebuild and release rerun on one registry", () => {
  // A fake registry: tag -> digest. Publishing never replaces a tag; the move follows movePlan.
  type Registry = Map<string, string>;
  function publish(reg: Registry, tag: string, digest: string): void {
    if (reg.has(tag)) throw new Error(`${tag} is already published`);
    reg.set(tag, digest);
  }
  function moveTag(reg: Registry, mode: "release" | "weekly", publishTag: string, movingTag: string): string {
    const verdict = movePlan({ mode, publishDigest: reg.get(publishTag) ?? "", movingDigest: reg.get(movingTag) ?? "" });
    if (verdict === "move") reg.set(movingTag, reg.get(publishTag) ?? "");
    return verdict;
  }

  it("keeps the weekly rebuild on -latest when the release is run again", () => {
    const reg: Registry = new Map();
    publish(reg, "1.0.0", "sha256:release");
    expect(moveTag(reg, "release", "1.0.0", "1.0.0-latest")).toBe("move");
    publish(reg, "1.0.0-20261214", "sha256:weekly");
    expect(moveTag(reg, "weekly", "1.0.0-20261214", "1.0.0-latest")).toBe("move");
    expect(reg.get("1.0.0-latest")).toBe("sha256:weekly");
    expect(moveTag(reg, "release", "1.0.0", "1.0.0-latest")).toBe("keep");
    expect(reg.get("1.0.0-latest")).toBe("sha256:weekly");
    expect(reg.get("1.0.0")).toBe("sha256:release");
  });

  it("finishes an interrupted release move on a rerun", () => {
    const reg: Registry = new Map();
    publish(reg, "1.0.0", "sha256:release");
    expect(moveTag(reg, "release", "1.0.0", "1.0.0-latest")).toBe("move");
    expect(moveTag(reg, "release", "1.0.0", "1.0.0-latest")).toBe("keep");
    expect(reg.get("1.0.0-latest")).toBe("sha256:release");
  });

  it("never replaces an existing publish tag", () => {
    const reg: Registry = new Map();
    publish(reg, "1.0.0", "sha256:release");
    expect(() => publish(reg, "1.0.0", "sha256:other")).toThrow(/already published/);
    expect(reg.get("1.0.0")).toBe("sha256:release");
  });
});

describe("releaseVersions and dateStamp", () => {
  it("orders by number, not by text", () => {
    expect(releaseVersions("v1.2.3\nv1.10.0\nv0.99.99\nv1.2.10\n")).toEqual(["1.10.0", "1.2.10", "1.2.3", "0.99.99"]);
  });
  it("pads month and day and uses UTC", () => {
    expect(dateStamp(new Date("2026-01-05T00:10:00Z"))).toBe("20260105");
    expect(dateStamp(new Date("2026-12-31T23:59:59-05:00"))).toBe("20270101");
  });
});

describe("tagsMain", () => {
  function run(env: Record<string, string>, input = "") {
    const out: string[] = [];
    const err: string[] = [];
    const code = tagsMain({ env, input, now: NOW, out: (s) => out.push(s), err: (s) => err.push(s) });
    return { code, out: out.join(""), err: err.join("") };
  }
  it("prints key=value lines", () => {
    const r = run({ EVENT: "push", REF: "v3.1.0" });
    expect(r.code).toBe(0);
    expect(r.out.split("\n")).toEqual([
      "skip=false", "mode=release", "version=3.1.0", "publish_tag=3.1.0", "moving_tag=3.1.0-latest", "source_tag=v3.1.0", "",
    ]);
  });
  it("prints skip and the reason", () => {
    const r = run({ EVENT: "push", REF: "main" });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^skip=true\nreason=.+\n$/);
  });
  it("returns 2 without EVENT", () => {
    expect(run({}).code).toBe(2);
  });
});

describe("scanMain", () => {
  function run(input: string, name?: string) {
    const out: string[] = [];
    const err: string[] = [];
    const code = scanMain({ env: name ? { IMAGE_NAME: name } : {}, input, out: (s) => out.push(s), err: (s) => err.push(s) });
    return { code, out: out.join(""), err: err.join("") };
  }
  const vuln = (id: string, severity: string, fixed?: string) => ({
    VulnerabilityID: id, Severity: severity, PkgName: "libfoo", InstalledVersion: "1.0", ...(fixed ? { FixedVersion: fixed } : {}),
  });
  const report = (...vs: unknown[]) => JSON.stringify({ Results: [{ Target: "debian", Vulnerabilities: vs }] });

  it("fails for a HIGH finding with a fix and names id, package and fixed version", () => {
    const r = run(report(vuln("CVE-2026-0001", "HIGH", "1.1")), "base linux/amd64");
    expect(r.code).toBe(1);
    expect(r.err).toContain("base linux/amd64: HIGH CVE-2026-0001 in libfoo 1.0 -> fixed in 1.1");
  });
  it("fails for a CRITICAL finding with a fix", () => {
    expect(run(report(vuln("CVE-2026-0002", "CRITICAL", "2.0"))).code).toBe(1);
  });
  it("prints but does not block a finding without a fix", () => {
    const r = run(report(vuln("CVE-2026-0003", "CRITICAL")));
    expect(r.code).toBe(0);
    expect(r.out).toContain("CVE-2026-0003");
    expect(r.out).toContain("(no fix)");
  });
  it("ignores lower severities", () => {
    const r = run(report(vuln("CVE-2026-0004", "MEDIUM", "1.1")));
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("CVE-2026-0004");
  });
  it("passes a report with no vulnerabilities, absent or null", () => {
    expect(run(JSON.stringify({ Results: [{ Target: "a" }] })).code).toBe(0);
    expect(run(JSON.stringify({ Results: [{ Target: "a", Vulnerabilities: null }] })).code).toBe(0);
  });
  it("returns 2 for a report that cannot be trusted", () => {
    const bad = [
      "not json", "", "null", "[]", "{}", JSON.stringify({ Results: [] }), JSON.stringify({ Results: [{}] }),
      JSON.stringify({ Results: [{ Target: 5 }] }),
      JSON.stringify({ Results: [{ Target: "a", Vulnerabilities: {} }] }),
      JSON.stringify({ Results: [{ Target: "a", Vulnerabilities: [{ VulnerabilityID: "x" }] }] }),
      JSON.stringify({ Results: [{ Target: "a", Vulnerabilities: [{ Severity: "HIGH" }] }] }),
      JSON.stringify({ Results: [{ Target: "a", Vulnerabilities: ["x"] }] }),
    ];
    for (const b of bad) expect(run(b).code, b).toBe(2);
  });
  it("reports every target in report order", () => {
    const input = JSON.stringify({
      Results: [
        { Target: "one", Vulnerabilities: [vuln("CVE-1", "HIGH", "1")] },
        { Target: "two", Vulnerabilities: [vuln("CVE-2", "HIGH", "2")] },
      ],
    });
    const r = run(input);
    expect(r.code).toBe(1);
    expect(r.err.indexOf("CVE-1")).toBeLessThan(r.err.indexOf("CVE-2"));
  });
  it("stays fast on a large report", () => {
    const many = Array.from({ length: 5000 }, (_, i) => vuln(`CVE-${i}`, "LOW", "1"));
    const input = report(...many);
    expect(input.length).toBeGreaterThan(500000);
    const started = performance.now();
    expect(run(input).code).toBe(0);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

interface Step { id?: string; name?: string; run?: string; if?: string; env?: Record<string, string>; uses?: string; with?: Record<string, unknown> }
interface Workflow {
  on: { push: { tags: string[] }; schedule: { cron: string }[]; workflow_dispatch: unknown };
  permissions: Record<string, string>;
  concurrency: { group: string; "cancel-in-progress": boolean };
  jobs: { publish: { permissions: Record<string, string>; env: Record<string, string>; steps: Step[] } };
}

describe("run-images.yml", () => {
  const text = read(".github/workflows/run-images.yml");
  const wf = parse(text) as Workflow;
  const job = wf.jobs.publish;
  const idx = (prefix: string): number => job.steps.findIndex((s) => s.name?.startsWith(prefix));
  const step = (prefix: string): Step => job.steps[idx(prefix)] ?? {};
  const run = (prefix: string): string => step(prefix).run ?? "";

  it("has the triggers and the smallest permissions", () => {
    expect(wf.on.push.tags).toEqual(["v*.*.*"]);
    expect(wf.on.schedule).toHaveLength(1);
    const fields = (wf.on.schedule[0]?.cron ?? "").split(" ");
    expect(fields).toHaveLength(5);
    expect(fields[2]).toBe("*");
    expect(fields[4]).toMatch(/^[0-6]$/);
    expect("workflow_dispatch" in wf.on).toBe(true);
    expect(wf.permissions).toEqual({});
    expect(job.permissions).toEqual({ contents: "read", packages: "write" });
    expect(wf.concurrency["cancel-in-progress"]).toBe(false);
  });
  it("has no expression in a run script and no $VAR in an env value", () => {
    expect(job.steps.filter((s) => (s.run ?? "").includes("${{"))).toEqual([]);
    const values = [job.env, ...job.steps.map((s) => s.env ?? {})].flatMap((e) => Object.values(e));
    expect(values.filter((v) => /\$(?!\{\{)[A-Za-z_{]/.test(String(v)))).toEqual([]);
  });
  it("uses the token only in the env of the login step", () => {
    const withSecret = job.steps.filter((s) => JSON.stringify(s).includes("secrets."));
    expect(withSecret.map((s) => s.name)).toEqual(["Log in to GHCR"]);
    expect(Object.keys(withSecret[0]?.env ?? {}).sort(byText)).toEqual(["REGISTRY_TOKEN", "REGISTRY_USER"]);
    expect(withSecret[0]?.run).toContain("--password-stdin");
    expect(text.match(/secrets\./g)).toHaveLength(1);
  });
  it("takes the namespace from the lowercased repository owner", () => {
    expect(job.env.OWNER).toBe("${{ github.repository_owner }}");
    expect(run("Prefix")).toContain("${OWNER,,}");
    expect(text).not.toMatch(/melomar/i);
  });
  it("lists the images of images/run, base first", () => {
    const names = (job.env.RUN_IMAGES ?? "").split(" ");
    const dockerfiles = readdirSync(new URL("../images/run", import.meta.url))
      .filter((f) => f.endsWith(".Dockerfile")).map((f) => f.replace(/\.Dockerfile$/, ""));
    expect(names[0]).toBe("base");
    expect([...names].sort(byText)).toEqual(dockerfiles.sort(byText));
  });
  it("guards fail-closed against a published tag", () => {
    const g = run("Guard");
    expect(g).toContain("imagetools inspect");
    expect(g).toContain("image-publish.mjs classify");
    expect(g).toContain("exit 1");
    expect(g).not.toMatch(/\|\|\s*echo/);
    expect(g).toContain("$PUBLISH_TAG");
  });
  it("runs Guard, Build, Scan, Check, Push, Move in this order", () => {
    const order = ["Guard", "Build", "Scan", "Check", "Push", "Move"].map(idx);
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
  it("scans both platforms with a pinned Trivy container", () => {
    const s = run("Scan");
    expect(job.env.TRIVY_IMAGE).toMatch(/:\d+\.\d+\.\d+$/);
    expect(job.env.TRIVY_IMAGE).not.toContain("latest");
    expect(s).toContain("$TRIVY_IMAGE");
    expect(s).toContain("node scripts/image-publish.mjs scan");
    expect(s).toContain("exit $failed");
    expect(s).not.toMatch(/set -[a-z]*e/);
    expect(s).not.toContain("docker.sock");
    expect(job.env.PLATFORMS).toBe("linux/amd64 linux/arm64");
    expect(s).toContain("$PLATFORMS");
  });
  it("checks the contents of every layer", () => {
    const c = run("Check");
    for (const part of ["docker save", "node scripts/image-contents.mjs", "$PLATFORMS", "exit $failed"]) expect(c).toContain(part);
    expect(c).not.toMatch(/set -[a-z]*e/);
  });
  it("pushes by digest to the publish tag only, and moves only the moving tag from the publish tag", () => {
    const push = run("Push");
    expect(push).toContain("skopeo copy --all --preserve-digests");
    expect(push).toContain(":$PUBLISH_TAG");
    expect(push).not.toContain("MOVING_TAG");
    expect(push).not.toContain("docker push");
    const move = run("Move");
    expect(move).toContain("skopeo copy --all --preserve-digests");
    expect(move).toMatch(/"docker:\/\/\$IMAGE_PREFIX-\$name:\$PUBLISH_TAG" "docker:\/\/\$IMAGE_PREFIX-\$name:\$MOVING_TAG"/);
    expect(move).toContain("node scripts/image-publish.mjs move");
    expect(move).toContain("MODE=\"$MODE\"");
    expect(move).not.toMatch(/docker (buildx|build|push)/);
  });
  it("lets the Move step run after an empty to-do list, and keeps Build to Push off it", () => {
    expect(step("Move").if).not.toContain("skip_build");
    expect(step("Move").if).toContain("skip_all");
    for (const n of ["Build", "Scan", "Check", "Push"]) expect(step(n).if, n).toContain("skip_build != 'true'");
  });
  it("skips everything for a weekly run whose base was never published", () => {
    const g = run("Guard");
    expect(g).toContain('"$MODE" = weekly');
    expect(g).toContain("$IMAGE_PREFIX-base:$VERSION");
    expect(g).toContain("skip_all=true");
  });
  it("builds from the release worktree, with the base reference for layers", () => {
    expect(run("Release")).toContain("git worktree add --detach");
    const b = run("Build");
    expect(b).toContain("versions.env");
    expect(b).toContain("BASE_IMAGE=$BASE_REF");
    expect(b).toContain("--platform linux/amd64,linux/arm64");
  });
  it("labels the base image with the release version, and only the base (#1464)", () => {
    const b = run("Build");
    const label = '--label "com.spaghetti-code-foundry.base-version=$VERSION"';
    expect(b).toContain(label);
    expect(b.split(label)).toHaveLength(2);
    // the label sits in the branch for the base; the layers keep BASE_IMAGE
    const layers = b.indexOf('if [ "$name" != base ]');
    const otherwise = b.indexOf("else", layers);
    expect(layers).toBeGreaterThanOrEqual(0);
    expect(b.indexOf("BASE_IMAGE=$BASE_REF", layers)).toBeLessThan(otherwise);
    expect(b.indexOf(label)).toBeGreaterThan(otherwise);
  });
});
