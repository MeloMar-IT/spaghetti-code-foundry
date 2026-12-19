import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gh, setLabels } from "../src/github.js";
import { inOrder } from "../src/queue/release-trigger.js";

/** Real child processes: the time limit of `gh()` must hold against a wrapper that does not stop (#1577). */
describe("the time limit of a gh call", () => {
  let dir: string;
  let before: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gh-timeout-"));
    before = process.env.FACTORY_GH_BIN;
  });
  afterEach(() => {
    if (before === undefined) delete process.env.FACTORY_GH_BIN;
    else process.env.FACTORY_GH_BIN = before;
    const pid = pidOf();
    if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });

  /** A script as `gh`. `$PIDFILE` in it is where it records the process the test must see gone or stop. */
  const script = (body: string) => {
    const path = join(dir, "gh");
    writeFileSync(path, `#!/bin/sh\nPIDFILE='${join(dir, "pid")}'\n${body}\n`, { mode: 0o755 });
    process.env.FACTORY_GH_BIN = path;
  };
  const pidOf = (): number | undefined => (existsSync(join(dir, "pid")) ? Number(readFileSync(join(dir, "pid"), "utf8")) || undefined : undefined);
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const STUBBORN = `echo $$ > "$PIDFILE"\ntrap '' TERM\nexec sleep 30`;
  const call = (timeoutMs: number) => gh(["issue", "edit", "1", "--add-label", "x"], undefined, timeoutMs);

  it("kills a gh that ignores SIGTERM", async () => {
    script(STUBBORN);
    await expect(call(1000)).rejects.toMatchObject({ killed: true });
    const pid = pidOf();
    expect(pid).toBeDefined();
    await vi.waitFor(() => expect(alive(pid!)).toBe(false));
  });

  const gone = async () => {
    const pid = pidOf();
    expect(pid).toBeDefined();
    await vi.waitFor(() => expect(alive(pid!)).toBe(false), { timeout: 10_000 });
  };

  it("ends when a child of the wrapper keeps the output open", async () => {
    script(`sleep 30 &\necho $! > "$PIDFILE"\nwait`);
    const started = Date.now();
    await expect(call(1000)).rejects.toMatchObject({ killed: true });
    expect(Date.now() - started).toBeLessThan(15_000);
    await gone();
  });

  it("rejects at the limit when the wrapper ended with 0 but its child keeps the output open", async () => {
    script(`sleep 30 &\necho $! > "$PIDFILE"\necho partial\nexit 0`);
    const started = Date.now();
    await expect(call(1000)).rejects.toMatchObject({ killed: true, message: expect.stringContaining("gh: timeout") });
    expect(Date.now() - started).toBeLessThan(15_000);
    await gone();
  });

  // The child does not hold the output, so only the kill of the whole group can stop its late write.
  for (const [wrapper, end] of [["that waits for it", "wait"], ["that has ended, while another holds the output", "sleep 30 &\nexit 0"]]) {
    it(`a delayed write of a child of a wrapper ${wrapper} never happens after the time limit`, async () => {
      const late = join(dir, "late");
      script(`sh -c 'sleep 4; echo wrote > "$1"' sh '${late}' >/dev/null 2>&1 &\necho $! > "$PIDFILE"\n${end}`);
      await expect(call(1000)).rejects.toMatchObject({ killed: true });
      await gone();
      expect(existsSync(late)).toBe(false);
    });
  }

  it("keeps the error of a gh that fails in time", async () => {
    script("echo boom >&2\nexit 3");
    await expect(gh(["issue", "view", "1"], undefined, 10_000)).rejects.toMatchObject({ code: 3, killed: false, stderr: "boom\n", message: expect.stringContaining("boom") });
  });

  it("hands the input to a call with a time limit", async () => {
    script("cat");
    await expect(gh(["api", "x", "--input", "-"], undefined, 10_000, "body")).resolves.toBe("body");
  });

  it("lets the issue's label order go on after a hung write", async () => {
    script(STUBBORN);
    const key = "labels:acme/app#1";
    await expect(inOrder(key, () => setLabels("acme/app", 1, "x", [], 300))).rejects.toMatchObject({ killed: true });
    await expect(inOrder(key, async () => "next")).resolves.toBe("next");
  });

  it("does not touch a call that ends in time", async () => {
    script("echo ok");
    await expect(gh(["issue", "view", "1"], undefined, 10_000)).resolves.toBe("ok\n");
  });
});
