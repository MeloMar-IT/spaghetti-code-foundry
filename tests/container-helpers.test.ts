import { afterEach, describe, expect, it, vi } from "vitest";
import { startContainerHelpers } from "../src/ops/container-helpers.js";
import { setupParts } from "../src/platform/setup.js";

describe("helpers in a container", () => {
  afterEach(() => vi.useRealTimers());

  it("runs the governor every minute, housekeeping every 3 hours and the digest once a day", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 1, 7, 0));
    const ran: string[] = [];
    const h = startContainerHelpers({ run: (name, done) => (ran.push(name), done()) });
    vi.advanceTimersByTime(4 * 3600_000);
    h.stop();
    vi.advanceTimersByTime(3600_000);
    const count = (n: string) => ran.filter((x) => x === n).length;
    expect(count("governor")).toBe(240);
    expect(count("housekeeping")).toBe(2);
    expect(count("digest")).toBe(1);
  });

  it("does not start a helper that still works, or today's digest after its time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 1, 9, 0));
    const ran: string[] = [];
    const h = startContainerHelpers({ run: (name) => void ran.push(name) });
    vi.advanceTimersByTime(10 * 60_000);
    h.stop();
    expect(ran).toEqual(["governor", "housekeeping"]);
  });

  it("says what Docker does instead in the setup check", () => {
    const parts = setupParts("linux", true);
    expect(parts.find((p) => p.part === "watchdog")?.notNeeded).toBe(true);
    expect(parts.find((p) => p.part === "schedules")?.level).toBe("full");
    expect(setupParts("linux").find((p) => p.part === "sandbox")?.notNeeded).toBeUndefined();
  });
});
