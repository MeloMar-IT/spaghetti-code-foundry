import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { publishFindingsList, type FindingsListSource } from "../src/sonar-run.js";
import type { SonarListedFinding } from "../src/sonar-scan.js";

// The decisions of the findings-list step (#1402), called directly with fakes: no server, no scanner, no process.
const FINDING: SonarListedFinding = { key: "K-1", severity: "High", rule: "ts:S1", path: "p:a.ts", line: 3, message: "m" };

let tmp: string;
let file: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "sonar-list-"));
  file = join(tmp, "sonar-findings.json");
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const source = (over: Partial<FindingsListSource> = {}): FindingsListSource => ({
  read: async () => ({ ok: true, findings: [FINDING] }),
  settled: async () => true,
  content: (findings) => JSON.stringify({ findings }),
  ...over,
});

describe("publishFindingsList", () => {
  it("writes the whole list, for the owner only, and says how many per severity", async () => {
    const line = await publishFindingsList(file, source());
    expect(line).toBe("sonar: findings list — 1 open findings (Blocker 0, High 1, Medium 0, Low 0)");
    expect(readFileSync(file, "utf8")).toBe(JSON.stringify({ findings: [FINDING] }));
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("writes nothing when the read is partial", async () => {
    const line = await publishFindingsList(file, source({ read: async () => ({ ok: false, why: "partial" }) }));
    expect(line).toBe("sonar: no findings list — could not be read in full");
    expect(existsSync(file)).toBe(false);
  });

  it("writes nothing above the limit, and says so", async () => {
    const line = await publishFindingsList(file, source({ read: async () => ({ ok: false, why: "too-many" }) }));
    expect(line).toBe("sonar: no findings list — more than 10000 open findings");
    expect(existsSync(file)).toBe(false);
  });

  it("writes nothing when the analysis is no longer settled", async () => {
    const line = await publishFindingsList(file, source({ settled: async () => false }));
    expect(line).toBe("sonar: no findings list — the analysis changed");
    expect(existsSync(file)).toBe(false);
  });

  it("writes nothing when the scan is cancelled during the read", async () => {
    const cancel = new AbortController();
    const line = await publishFindingsList(
      file,
      source({ signal: cancel.signal, read: async () => (cancel.abort(), { ok: true, findings: [FINDING] }) }),
    );
    expect(line).toBe("sonar: no findings list — the scan was cancelled");
    expect(existsSync(file)).toBe(false);
  });

  it("keeps the report's way out of it: a folder in the file's place is not removed and nothing is left beside it", async () => {
    mkdirSync(file);
    const line = await publishFindingsList(file, source());
    expect(line).toBe("sonar: no findings list — it could not be written");
    expect(statSync(file).isDirectory()).toBe(true);
    expect(existsSync(`${file}.tmp`)).toBe(false);
  });

  it("says it could not be written when the content cannot be made", async () => {
    const line = await publishFindingsList(file, source({ content: () => { throw new Error("boom"); } }));
    expect(line).toBe("sonar: no findings list — it could not be written");
    expect(existsSync(file)).toBe(false);
  });
});
