// Tag rules and scan decision for publishing the images (#1460).
// `tags`: reads `git tag --list` on stdin, env EVENT, REF; prints key=value lines for $GITHUB_OUTPUT.
// `scan`: reads a Trivy JSON report on stdin, env IMAGE_NAME. Exit code: 0 pass, 1 a HIGH or CRITICAL finding has a fix, 2 bad report.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SEVERITIES = Object.freeze(["HIGH", "CRITICAL"]);

const VERSION = /^v(\d+)\.(\d+)\.(\d+)$/;

/** Plain `vX.Y.Z` lines to `X.Y.Z`, highest first (numeric order). */
export function releaseVersions(text) {
  const found = [];
  for (const line of String(text ?? "").split("\n")) {
    const m = VERSION.exec(line.trim());
    if (m) found.push([Number.parseInt(m[1], 10), Number.parseInt(m[2], 10), Number.parseInt(m[3], 10)]);
  }
  found.sort((a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2]);
  return found.map((v) => v.join("."));
}

/** UTC date as YYYYMMDD. */
export function dateStamp(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
}

/** What to publish for this event. A release gets X.Y.Z; the weekly run never does. */
export function imageTags(o) {
  if (o.event === "push") {
    const ref = String(o.ref ?? "");
    if (!VERSION.test(ref)) return { skip: true, reason: `${ref || "this ref"} is not a plain vX.Y.Z tag` };
    const version = ref.slice(1);
    return { skip: false, mode: "release", version, publishTag: version, movingTag: `${version}-latest`, sourceTag: ref };
  }
  if (o.event === "schedule" || o.event === "workflow_dispatch") {
    const version = releaseVersions(o.tags)[0];
    if (!version) return { skip: true, reason: "no release tag vX.Y.Z found" };
    return {
      skip: false, mode: "weekly", version,
      publishTag: `${version}-${dateStamp(o.now)}`, movingTag: `${version}-latest`, sourceTag: `v${version}`,
    };
  }
  return { skip: true, reason: `event ${o.event || "(none)"} does not publish run images` };
}

/** Runs `tags`. Prints key=value lines. */
export function tagsMain(o) {
  const event = o.env.EVENT;
  if (!event) {
    o.err("EVENT is missing\n");
    return 2;
  }
  const plan = imageTags({ event, ref: o.env.REF ?? "", tags: o.input, now: o.now });
  if (plan.skip) {
    o.out(`skip=true\nreason=${plan.reason.replace(/[\r\n]+/g, " ")}\n`);
    return 0;
  }
  o.out(`skip=false\nmode=${plan.mode}\nversion=${plan.version}\npublish_tag=${plan.publishTag}\nmoving_tag=${plan.movingTag}\nsource_tag=${plan.sourceTag}\n`);
  return 0;
}

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** An error text when the Trivy report does not have the expected shape, else null. */
export function validateReport(report) {
  if (!isObject(report)) return "the report is not an object";
  const results = report.Results;
  if (!Array.isArray(results) || results.length === 0) return "the report has no Results, so nothing was scanned";
  for (const [i, r] of results.entries()) {
    if (!isObject(r) || typeof r.Target !== "string") return `Results[${i}] has no Target`;
    const v = r.Vulnerabilities;
    if (v === undefined || v === null) continue;
    if (!Array.isArray(v)) return `Results[${i}].Vulnerabilities is not a list`;
    for (const x of v) {
      if (!isObject(x) || typeof x.VulnerabilityID !== "string" || typeof x.Severity !== "string") {
        return `Results[${i}] has a vulnerability without VulnerabilityID or Severity`;
      }
    }
  }
  return null;
}

/** HIGH and CRITICAL findings of a valid report, in report order. */
export function findings(report) {
  const list = [];
  for (const r of report.Results) {
    for (const v of r.Vulnerabilities ?? []) {
      if (!SEVERITIES.includes(v.Severity)) continue;
      list.push({
        target: r.Target, id: v.VulnerabilityID, severity: v.Severity,
        pkg: typeof v.PkgName === "string" ? v.PkgName : "?",
        installed: typeof v.InstalledVersion === "string" ? v.InstalledVersion : "?",
        fixed: typeof v.FixedVersion === "string" ? v.FixedVersion : "",
      });
    }
  }
  return list;
}

/** The findings that stop a push: they have a fixed version. */
export function blocking(list) {
  return list.filter((f) => f.fixed !== "");
}

/**
 * Reads the result of a registry lookup (`imagetools inspect`, `skopeo inspect`): `yes` when it succeeded,
 * `no` only for a confirmed missing manifest, `error` for anything else (the caller retries, then fails closed).
 */
export function classify({ code, output }) {
  if (Number.parseInt(String(code ?? "1"), 10) === 0) return "yes";
  if (/MANIFEST_UNKNOWN|manifest unknown/i.test(String(output ?? ""))) return "no";
  return "error";
}

/**
 * Whether the moving tag should now point at the published digest.
 * - "fail": no publish digest, or an unknown mode.
 * - "move": the moving tag is missing, or a weekly run has a newer build.
 * - "keep": the moving tag already has this digest, or a release run would replace a newer weekly rebuild.
 */
export function movePlan({ mode, publishDigest, movingDigest }) {
  if (!publishDigest || (mode !== "release" && mode !== "weekly")) return "fail";
  if (!movingDigest) return "move";
  if (movingDigest === publishDigest) return "keep";
  return mode === "weekly" ? "move" : "keep";
}

/** Runs `classify` or `move` for the workflow. `move` takes env MODE, PUBLISH_DIGEST, MOVING_DIGEST. */
export function moveMain(o) {
  const verdict = movePlan({
    mode: o.env.MODE ?? "",
    publishDigest: o.env.PUBLISH_DIGEST ?? "",
    movingDigest: o.env.MOVING_DIGEST ?? "",
  });
  o.out(`${verdict}\n`);
  return verdict === "fail" ? 2 : 0;
}

/** Runs `scan`. */
export function scanMain(o) {
  const name = o.env.IMAGE_NAME || "image";
  let report;
  try {
    report = JSON.parse(String(o.input ?? ""));
  } catch {
    o.err(`${name}: the scan report is not valid JSON\n`);
    return 2;
  }
  const bad = validateReport(report);
  if (bad !== null) {
    o.err(`${name}: ${bad}\n`);
    return 2;
  }
  const list = findings(report);
  for (const f of list.filter((x) => x.fixed === "")) {
    o.out(`${name}: ${f.severity} ${f.id} in ${f.pkg} ${f.installed} (no fix) [${f.target}]\n`);
  }
  const stop = blocking(list);
  for (const f of stop) {
    o.err(`${name}: ${f.severity} ${f.id} in ${f.pkg} ${f.installed} -> fixed in ${f.fixed} [${f.target}]\n`);
  }
  if (stop.length > 0) return 1;
  o.out(`${name}: no HIGH or CRITICAL finding with a fix (${report.Results.length} targets)\n`);
  return 0;
}

const isMain = process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const io = {
    env: process.env,
    input: readFileSync(0, "utf8"),
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  };
  const cmd = process.argv[2];
  if (cmd === "tags") process.exitCode = tagsMain({ ...io, now: new Date() });
  else if (cmd === "scan") process.exitCode = scanMain(io);
  else if (cmd === "classify") {
    process.stdout.write(`${classify({ code: process.env.CODE, output: io.input })}\n`);
  } else if (cmd === "move") process.exitCode = moveMain(io);
  else {
    process.stderr.write("usage: image-publish.mjs tags|scan|classify|move\n");
    process.exitCode = 2;
  }
}
