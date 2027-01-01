import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RepoRecord } from "../src/auth/repos.js";
import { sonarScanAfter } from "../src/engine/sonar-step.js";
import { sonarWhyMessage } from "../src/sonar-check.js";
import { NOT_SCANNED_CHECKS, SCAN_CANCELLED } from "../src/sonar-run.js";
import { NOT_SCANNED_PARTIAL } from "../src/sonar-scan.js";
import {
  CAUSE_REASON,
  NOTE_NO_ANSWER,
  NOTE_NO_TOKEN,
  NOTE_TIMED_OUT,
  NOTE_TOKEN_REFUSED,
  nextUnscanned,
  readUnscanned,
  recordScanOutcome,
  scanOutcomeOf,
  sonarCauseOf,
  sonarUnscannedPath,
  unscannedNotices,
  unscannedTitle,
  type ScanOutcome,
  type SonarCause,
  type UnscannedEntry,
} from "../src/sonar-unscanned.js";

// Clearly fake values; the test setup gives every run its own data folder.
const SECRET = "FakeTokenValue0123456789";
const SERVER = "https://sonar.example.invalid/private/path";
const T0 = new Date("2026-01-01T00:00:00.000Z");
const T1 = new Date("2026-01-02T00:00:00.000Z");
const notScanned = (cause: SonarCause | undefined): ScanOutcome => ({ kind: "not-scanned", cause });
const line = (reason: string) => `sonar: NOT SCANNED — ${reason}; the release goes on`;

beforeEach(() => rmSync(sonarUnscannedPath(), { force: true }));
afterEach(() => {
  rmSync(sonarUnscannedPath(), { force: true });
  rmSync(`${sonarUnscannedPath()}.tmp`, { recursive: true, force: true });
});

describe("sonarCauseOf", () => {
  it("knows the notes and the reasons the tool prints", () => {
    expect(sonarCauseOf(NOTE_NO_ANSWER)).toBe("no-answer");
    expect(sonarCauseOf(sonarWhyMessage({ ok: false, why: "refused" }, 10_000))).toBe("no-answer");
    expect(sonarCauseOf(NOTE_TIMED_OUT)).toBe("timeout");
    expect(sonarCauseOf(sonarWhyMessage({ ok: false, why: "timeout" }, 10_000))).toBe("timeout");
    expect(sonarCauseOf("the analysis did not finish in time")).toBe("timeout");
    for (const t of [NOTE_TOKEN_REFUSED, NOTE_NO_TOKEN, "the server does not accept the token", "the token may not run analyses", "the token's user may not create projects: give it Create Projects"]) expect(sonarCauseOf(t)).toBe("token");
    for (const t of ["Docker is not available", "the scanner (sonar-scanner) is not installed", "the scanner failed (exit code 2)"]) expect(sonarCauseOf(t)).toBe("scanner");
  });

  it("gives undefined for red checks and a cancel, and other for the rest", () => {
    expect(sonarCauseOf(NOT_SCANNED_CHECKS)).toBeUndefined();
    expect(sonarCauseOf(SCAN_CANCELLED)).toBeUndefined();
    expect(sonarCauseOf(NOT_SCANNED_PARTIAL)).toBe("other");
    expect(sonarCauseOf("something new")).toBe("other");
  });
});

describe("scanOutcomeOf", () => {
  it("reads the last recognized result line", () => {
    expect(scanOutcomeOf(`${line(NOTE_NO_ANSWER)}\nsonar: scanned — 0 open findings (Blocker 0)\n`)).toEqual({ kind: "scanned" });
    expect(scanOutcomeOf(`sonar: scanned — 1 open findings\n${line(NOTE_TIMED_OUT)}\r\n`)).toEqual(notScanned("timeout"));
    expect(scanOutcomeOf(line(NOT_SCANNED_CHECKS))).toEqual(notScanned(undefined));
  });

  it("gives undefined without a recognized line", () => {
    for (const out of ["", "sonar-delivered: the fixes are on the branch", "sonar: off — no SonarQube server is set; the release runs as before", "sonar: NOT SCANNED — x", `sonar: NOT SCANNED — ${"a".repeat(300)}; the release goes on`, "text sonar: scanned — x"]) expect(scanOutcomeOf(out)).toBeUndefined();
  });
});

describe("nextUnscanned", () => {
  const open: UnscannedEntry = { repo: "acme/app", since: T0.toISOString(), cause: "token" };
  it("opens, keeps the start, updates the cause, closes, and ignores red checks", () => {
    expect(nextUnscanned(undefined, notScanned("token"), "acme/app", T0)).toEqual(open);
    expect(nextUnscanned(open, notScanned("token"), "acme/app", T1)).toBe("same");
    expect(nextUnscanned(open, notScanned("timeout"), "acme/app", T1)).toEqual({ ...open, cause: "timeout" });
    expect(nextUnscanned(open, { kind: "scanned" }, "acme/app", T1)).toBeUndefined();
    expect(nextUnscanned(undefined, { kind: "scanned" }, "acme/app", T1)).toBe("same");
    expect(nextUnscanned(open, notScanned(undefined), "acme/app", T1)).toBe("same");
  });
});

describe("recordScanOutcome", () => {
  it("opens, keeps the start, and closes", () => {
    expect(recordScanOutcome("r1", "acme/app", notScanned("token"), T0)).toBe("opened");
    expect(recordScanOutcome("r1", "acme/app", notScanned("token"), T1)).toBe("unchanged");
    expect(recordScanOutcome("r1", "acme/app", notScanned("timeout"), T1)).toBe("updated");
    expect(readUnscanned()).toEqual({ r1: { repo: "acme/app", since: T0.toISOString(), cause: "timeout" } });
    expect(recordScanOutcome("r1", "acme/app", { kind: "scanned" }, T1)).toBe("closed");
    expect(readUnscanned()).toEqual({});
  });

  it("never overwrites a file it cannot read", () => {
    writeFileSync(sonarUnscannedPath(), "{ not json");
    const logs: string[] = [];
    expect(recordScanOutcome("r1", "acme/app", notScanned("token"), T0, (m) => void logs.push(m))).toBe("not-saved");
    expect(readFileSync(sonarUnscannedPath(), "utf8")).toBe("{ not json");
    expect(logs).toEqual(["sonar: sonar-unscanned.json unreadable, not changed"]);
    expect(readUnscanned()).toEqual({});
  });

  it("keeps the entry of another repository as it is, and reads an unknown cause as other", () => {
    const other = { repo: "acme/other", since: "2026-01-01T00:00:00.000Z", cause: "from-the-future", extra: { a: 1 } };
    writeFileSync(sonarUnscannedPath(), JSON.stringify({ version: 1, repos: { r9: other } }));
    expect(readUnscanned().r9?.cause).toBe("other");
    expect(recordScanOutcome("r1", "acme/app", notScanned("token"), T0)).toBe("opened");
    const file = JSON.parse(readFileSync(sonarUnscannedPath(), "utf8")) as { version: number; repos: Record<string, unknown> };
    expect(file.version).toBe(1);
    expect(file.repos.r9).toEqual(other);
    expect(recordScanOutcome("r1", "acme/app", { kind: "scanned" }, T1)).toBe("closed");
    expect((JSON.parse(readFileSync(sonarUnscannedPath(), "utf8")) as { repos: Record<string, unknown> }).repos.r9).toEqual(other);
  });

  it("keeps the old file when the write fails", () => {
    recordScanOutcome("r1", "acme/app", notScanned("token"), T0);
    const before = readFileSync(sonarUnscannedPath(), "utf8");
    mkdirSync(`${sonarUnscannedPath()}.tmp/x`, { recursive: true });
    const logs: string[] = [];
    expect(recordScanOutcome("r2", "acme/two", notScanned("token"), T1, (m) => void logs.push(m))).toBe("not-saved");
    expect(readFileSync(sonarUnscannedPath(), "utf8")).toBe(before);
    expect(logs).toEqual(["sonar: sonar-unscanned.json not saved"]);
  });
});

describe("unscannedNotices", () => {
  it("leaves out a repository that is gone, and cuts the title", () => {
    recordScanOutcome("r1", "acme/app", notScanned("token"), T0);
    recordScanOutcome("r2", "acme/gone", notScanned("timeout"), T1);
    expect(unscannedNotices((id) => id === "r1")).toEqual([{ key: "sonar-unscanned|r1", repoId: "r1", repo: "acme/app", since: T0.toISOString(), cause: "token" }]);
    expect(unscannedTitle("a".repeat(300)).length).toBeLessThanOrEqual(60);
    expect(unscannedTitle("acme/app")).toBe("SonarQube: acme/app not scanned");
  });
});

describe("what is kept", () => {
  it("never holds a token, an address or text of the output", () => {
    const calls: unknown[][] = [];
    const rec = { id: "r1", url: "https://github.com/acme/app", method: "github-token" } as unknown as RepoRecord;
    const output = `${line(`the token's user ${SECRET} at ${SERVER} may not run analyses`)}\n`;
    sonarScanAfter({ id: "sonar_scan" }, { vars: { github_repo: "acme/app" } }, output, undefined, { record: () => rec, keep: (...a) => (calls.push(a), "opened"), now: () => T0 });
    expect(JSON.stringify(calls)).not.toContain(SECRET);
    expect(JSON.stringify(calls)).not.toContain(SERVER);
    // the same through the real store, the item and the notice
    recordScanOutcome("r1", "acme/app", scanOutcomeOf(output) ?? { kind: "scanned" }, T0);
    const everything = readFileSync(sonarUnscannedPath(), "utf8") + JSON.stringify(unscannedNotices(() => true)) + Object.values(CAUSE_REASON).join(" ");
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain("sonar.example.invalid");
    expect(readUnscanned().r1?.cause).toBe("token");
  });
});

describe("sonarScanAfter", () => {
  const rec = { id: "r1", url: "https://github.com/acme/app", method: "github-token" } as unknown as RepoRecord;
  it("changes nothing for red checks, a cancel, the off line, the delivered branch or no result line", () => {
    recordScanOutcome("r1", "acme/app", notScanned("token"), T0);
    const before = readFileSync(sonarUnscannedPath(), "utf8");
    for (const out of [
      line(NOT_SCANNED_CHECKS),
      line(SCAN_CANCELLED),
      "sonar: off — no SonarQube server is set; the release runs as before",
      "sonar-delivered: the fixes are on the branch",
      "nothing to say",
    ]) sonarScanAfter({ id: "sonar_scan" }, { vars: { github_repo: "acme/app" } }, out, undefined, { record: () => rec });
    expect(readFileSync(sonarUnscannedPath(), "utf8")).toBe(before);
  });

  it("ignores another step, and never throws when the store does", () => {
    const calls: unknown[][] = [];
    const keep = (...a: unknown[]) => (calls.push(a), "opened" as const);
    const out = `${line(NOTE_NO_ANSWER)}\n`;
    sonarScanAfter({ id: "sonar_fix_rescan" }, { vars: { github_repo: "acme/app" } }, out, undefined, { record: () => rec, keep });
    sonarScanAfter({ id: "sonar_scan" }, { vars: { github_repo: "acme/app" } }, "no result line", undefined, { record: () => rec, keep });
    sonarScanAfter({ id: "sonar_scan" }, { vars: { github_repo: "acme/app" } }, out, undefined, { record: () => undefined, keep });
    expect(calls).toEqual([]);
    const logs: string[] = [];
    expect(() =>
      sonarScanAfter({ id: "sonar_scan" }, { vars: { github_repo: "acme/app" } }, out, (m) => void logs.push(m), {
        record: () => rec,
        keep: () => {
          throw new Error(`disk full ${SECRET}`);
        },
      }),
    ).not.toThrow();
    expect(logs).toEqual(["sonar: the scan result could not be recorded"]);
  });
});
