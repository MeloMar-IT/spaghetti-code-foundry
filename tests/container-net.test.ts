import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { restartNeeded } from "../src/server/api-restart.js";
import { defaultGateway, gatewayTrust, trustLine } from "../src/server/gateway.js";
import type { ApiContext } from "../src/server/server.js";

const HEADER = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT";
const line = (destination: string, gateway: string, flags: string) => `eth0\t${destination}\t${gateway}\t${flags}\t0\t0\t0\t00000000\t0\t0\t0`;
const TABLE = [HEADER, line("000011AC", "00000000", "0001"), line("00000000", "010011AC", "0003"), ""].join("\n");

describe("defaultGateway", () => {
  it("reads the default route of a Docker bridge", () => expect(defaultGateway(TABLE)).toBe("172.17.0.1"));
  it.each([
    ["no default route", [HEADER, line("000011AC", "00000000", "0001")].join("\n")],
    ["no gateway flag", line("00000000", "010011AC", "0001")],
    ["an empty gateway", line("00000000", "00000000", "0003")],
    ["malformed hex", line("00000000", "01001XAC", "0003")],
    ["malformed flags", line("00000000", "010011AC", "x3")],
    ["empty text", ""],
  ])("is undefined with %s", (_name, text) => expect(defaultGateway(text)).toBeUndefined());
});

describe("gatewayTrust", () => {
  const trust = (value: string | undefined, read = () => TABLE) => gatewayTrust({ SCF_CONTAINER: "1", SCF_TRUST_GATEWAY: value }, read);
  const unreadable = (): string => {
    throw new Error("unreadable");
  };

  it("outside a container trusts nothing and does not read the route", () => {
    const read = vi.fn(() => TABLE);
    expect(gatewayTrust({ SCF_TRUST_GATEWAY: "1" }, read)).toEqual({ problem: expect.stringContaining("SCF_CONTAINER=1") });
    for (const env of [{}, { SCF_TRUST_GATEWAY: "" }, { SCF_TRUST_GATEWAY: "0" }]) expect(gatewayTrust(env, read)).toEqual({});
    expect(read).not.toHaveBeenCalled();
  });
  it.each([undefined, "", "0"])("is off for %j", (value) => expect(trust(value)).toEqual({}));
  it("1 is the default gateway", () => expect(trust("1")).toEqual({ address: "172.17.0.1" }));
  it("takes an address", () => expect(trust("10.0.0.1", unreadable)).toEqual({ address: "10.0.0.1" }));
  it("fails closed on an unreadable route", () => expect(trust("1", unreadable)).toEqual({ problem: expect.stringContaining("/proc/net/route") }));
  it.each(["256.1.1.1", "yes", "1.2.3", "::1"])("fails closed on %s", (value) => {
    expect(trust(value)).toEqual({ problem: expect.stringContaining("must be 1 or an IPv4 address") });
  });
});

describe("trustLine", () => {
  it("names the trusted address", () => expect(trustLine(true, { address: "172.17.0.1" })).toContain("requests from 172.17.0.1"));
  it("says how to create the first admin when the port is not trusted", () => {
    expect(trustLine(true, {})).toContain('not trusted (SCF_TRUST_GATEWAY is not set); create the first admin with "scf user create --admin"');
    expect(trustLine(true, { problem: "broken" })).toContain('container: broken; create the first admin with "scf user create --admin"');
  });
  it("outside a container only reports a problem", () => {
    expect(trustLine(false, {})).toBeUndefined();
    expect(trustLine(false, { problem: "ignored" })).toBe("ignored");
  });
});

describe("restartNeeded and the listen address", () => {
  // only what restartNeeded reads
  const ctx = { fileConfig: () => ConfigSchema.parse({}), listen: "0.0.0.0" } as unknown as ApiContext;
  afterEach(() => vi.unstubAllEnvs());

  it("in a container a saved loopback listen is no change", () => {
    vi.stubEnv("SCF_CONTAINER", "1");
    expect(restartNeeded(ctx)).toEqual([]);
  });
  it("outside a container it is", () => {
    vi.stubEnv("SCF_CONTAINER", "0");
    expect(restartNeeded(ctx).map((n) => n.key)).toEqual(["server.listen"]);
  });
});
