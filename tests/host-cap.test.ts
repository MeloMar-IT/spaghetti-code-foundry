import { describe, expect, it } from "vitest";
import { hostRunCap, readHostSize } from "../src/ops/caps.js";

const GiB = 1024 ** 3;
const base = { configured: 10, totalMemBytes: 64 * GiB, cpuCount: 64, memoryMb: 4096, cpus: 2 };

describe("hostRunCap", () => {
  it("memory holds", () => {
    const r = hostRunCap({ ...base, totalMemBytes: 16 * GiB, cpuCount: 16 });
    expect(r).toMatchObject({ runs: 4, by: "memory" });
    expect(r.why).toContain("16384 MB");
  });
  it("processors hold", () => {
    const r = hostRunCap({ ...base, configured: 6, totalMemBytes: 32 * GiB, cpuCount: 8 });
    expect(r).toMatchObject({ runs: 4, by: "processors" });
    expect(r.why).toContain("8 processors");
  });
  it("configured holds on a big host", () => {
    expect(hostRunCap({ ...base, configured: 2 })).toEqual({ runs: 2, by: "configured", why: "" });
  });
  it("ties go to configured, then memory", () => {
    expect(hostRunCap({ ...base, configured: 4, totalMemBytes: 16 * GiB }).by).toBe("configured");
    expect(hostRunCap({ ...base, totalMemBytes: 16 * GiB, cpuCount: 8 }).by).toBe("memory");
  });
  it("fractions of a processor", () => {
    expect(hostRunCap({ ...base, configured: 20, cpuCount: 8, cpus: 0.5 }).runs).toBe(16);
  });
  it("can be 0 when not one container fits", () => {
    expect(hostRunCap({ ...base, totalMemBytes: 1 * GiB, memoryMb: 2048 })).toMatchObject({ runs: 0, by: "memory" });
    expect(hostRunCap({ ...base, cpuCount: 1 })).toMatchObject({ runs: 0, by: "processors" });
  });
  it("ignores a host number that is unknown", () => {
    expect(hostRunCap({ ...base, cpuCount: 0, totalMemBytes: 16 * GiB }).by).toBe("memory");
    expect(hostRunCap({ ...base, totalMemBytes: Number.NaN, cpuCount: 8 }).by).toBe("processors");
    expect(hostRunCap({ ...base, totalMemBytes: -1, cpuCount: Number.POSITIVE_INFINITY })).toMatchObject({ runs: 10, by: "configured" });
  });
  it("keeps a configured 0", () => {
    expect(hostRunCap({ ...base, configured: 0 })).toMatchObject({ runs: 0, by: "configured" });
  });
  it("reads the size of this computer as finite positive numbers", () => {
    const h = readHostSize();
    expect(Number.isFinite(h.totalMemBytes) && h.totalMemBytes > 0).toBe(true);
    expect(Number.isFinite(h.cpuCount) && h.cpuCount >= 0).toBe(true);
  });
});
