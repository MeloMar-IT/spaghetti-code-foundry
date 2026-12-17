// compose.containers.yaml: run containers for the Compose server (the container service of the host over TCP).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
interface Svc { user?: string; environment?: Record<string, string>; extra_hosts?: string[]; secrets?: string[]; volumes?: string[]; ports?: string[] }
interface Compose { services: Record<string, Svc>; secrets?: Record<string, { file?: string }>; volumes?: Record<string, unknown> }
const base = parse(read("compose.yaml")) as Compose;
const over = parse(read("compose.containers.yaml")) as Compose;
const o = over.services.scf as Svc;

describe("compose.yaml", () => {
  it("takes the data mount from SCF_DATA and keeps the named volume as the default", () => {
    expect(base.services.scf?.volumes).toEqual(["${SCF_DATA:-scf-data}:/data"]);
    expect(base.volumes).toHaveProperty("scf-data");
  });
  it("still publishes the port on this computer only", () => {
    expect(base.services.scf?.ports).toEqual(["127.0.0.1:${SCF_PORT:-4777}:4777"]);
  });
});

describe("compose.containers.yaml", () => {
  it("reaches the host service by name over TCP with the token from a Docker secret file", () => {
    expect(o.environment?.SCF_CONTAINERS_URL).toBe("tcp://host.docker.internal:${SCF_CONTAINERS_PORT:-4780}");
    expect(o.environment?.SCF_CONTAINERS_TOKEN_FILE).toBe("/run/secrets/scf-containers-token");
    expect(o.secrets).toEqual(["scf-containers-token"]);
    expect(over.secrets?.["scf-containers-token"]?.file).toBe("${SCF_DATA:?set SCF_DATA in .env to the data folder of the container service}/containers/token");
  });
  it("knows the host name on Linux too, and runs as the host user", () => {
    expect(o.extra_hosts).toEqual(["host.docker.internal:host-gateway"]);
    expect(o.user).toBe("${SCF_UID:-1000}:${SCF_GID:-1000}");
  });
  it("holds no secret value and does not touch the port or the credential key", () => {
    const text = read("compose.containers.yaml");
    expect(text).not.toMatch(/[0-9a-f]{64}/);
    expect(o.ports).toBeUndefined();
    expect(o.volumes).toBeUndefined(); // the data mount is the one of compose.yaml
    expect(Object.keys(over.secrets ?? {})).toEqual(["scf-containers-token"]);
  });
  it("is described in the guide and the how-to page, with the files and the settings it needs", () => {
    const guide = read("docs/USER_GUIDE.md");
    const page = read("website/content/how-to/docker.md");
    for (const t of ["compose.containers.yaml", "SCF_DATA", "SCF_UID", "scf containers --tcp", "scf-containers-token", "host.docker.internal"]) expect(guide, t).toContain(t);
    expect(page).toContain("compose.containers.yaml");
    expect(guide).toContain("### Run containers with the Compose server");
  });
});
