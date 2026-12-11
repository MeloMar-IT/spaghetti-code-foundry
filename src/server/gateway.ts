// The one extra peer a Foundry in a container may trust: the gateway of its network, where requests
// through a published port come from (#1370). The container cannot see how the host bound that port,
// so the admin opts in with SCF_TRUST_GATEWAY. Anything unreadable or invalid means not trusted.
import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { inContainer } from "../platform/setup.js";

export interface GatewayTrust {
  /** The IPv4 address whose requests count as from this computer. */
  address?: string;
  /** Why SCF_TRUST_GATEWAY has no effect, for the log. */
  problem?: string;
}

const HEX_ADDRESS = /^[0-9a-f]{8}$/i;
const HEX = /^[0-9a-f]+$/i;
const RTF_GATEWAY = 0x2;

/** The default gateway in the text of /proc/net/route (little-endian hex), or undefined. */
export function defaultGateway(routeText: string): string | undefined {
  for (const line of routeText.split("\n")) {
    const [, destination, gateway = "", flags = ""] = line.trim().split(/\s+/);
    if (destination !== "00000000" || gateway === "00000000" || !HEX_ADDRESS.test(gateway)) continue;
    if (!HEX.test(flags) || (Number.parseInt(flags, 16) & RTF_GATEWAY) === 0) continue;
    return [6, 4, 2, 0].map((i) => Number.parseInt(gateway.slice(i, i + 2), 16)).join(".");
  }
  return undefined;
}

/** What SCF_TRUST_GATEWAY asks for. `readRoute` is only called for the value 1 in a container. */
export function gatewayTrust(env: NodeJS.ProcessEnv, readRoute: () => string): GatewayTrust {
  const value = env.SCF_TRUST_GATEWAY ?? "";
  if (value === "" || value === "0") return {};
  if (!inContainer(env)) return { problem: "SCF_TRUST_GATEWAY works only with SCF_CONTAINER=1; ignored" };
  if (value === "1") {
    let address: string | undefined;
    try {
      address = defaultGateway(readRoute());
    } catch {
      address = undefined; // unreadable: not trusted, and the problem below says so
    }
    return address ? { address } : { problem: "SCF_TRUST_GATEWAY=1, but the default gateway could not be read from /proc/net/route; the published port is not trusted" };
  }
  if (isIPv4(value)) return { address: value };
  return { problem: "SCF_TRUST_GATEWAY must be 1 or an IPv4 address; the published port is not trusted" };
}

/** The log line of a start, or undefined when there is nothing to say. */
export function trustLine(container: boolean, trust: GatewayTrust): string | undefined {
  if (!container) return trust.problem;
  if (trust.address) return `container: requests from ${trust.address} (the gateway, SCF_TRUST_GATEWAY) count as from this computer — publish the port on 127.0.0.1 only`;
  const why = trust.problem ?? "the published port is not trusted (SCF_TRUST_GATEWAY is not set)";
  return `container: ${why}; create the first admin with "scf user create --admin" in the container`;
}

let cached: GatewayTrust | undefined;

/** The trust of this process, read once. */
export function containerGatewayTrust(): GatewayTrust {
  cached ??= gatewayTrust(process.env, () => readFileSync("/proc/net/route", "utf8"));
  return cached;
}

/** The trusted gateway address of this process, if any. */
export const localGateway = (): string | undefined => containerGatewayTrust().address;
