import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { DEFAULT_STOP_GRACE_SECONDS } from "../src/container.js";

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

/** Dockerfile stages: split at FROM lines, join `\` continuations, drop comments. */
function stages(): string[][] {
  const lines = read("Dockerfile").replace(/\\\n/g, " ").split("\n")
    .map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
  const out: string[][] = [];
  for (const l of lines) {
    if (l.startsWith("FROM ")) out.push([]);
    out[out.length - 1]?.push(l);
  }
  return out;
}

const SECRETISH = /KEY|TOKEN|SECRET|PASSWORD/i;
const all = stages();
const last = all[all.length - 1] ?? [];
const lastText = last.join("\n");

interface Compose {
  services: Record<string, {
    image: string; ports: string[]; volumes: string[]; secrets: string[];
    environment: Record<string, string>; stop_grace_period: string;
  }>;
  volumes: Record<string, unknown>;
  secrets: Record<string, Record<string, unknown>>;
}
const compose = parse(read("compose.yaml")) as Compose;
const svc = Object.values(compose.services)[0];

describe("Dockerfile", () => {
  it("builds, packs and installs production dependencies in earlier stages", () => {
    expect(all.length).toBeGreaterThanOrEqual(2);
    const first = (all[0] ?? []).join("\n");
    expect(first).toMatch(/npm ci/);
    expect(first).toMatch(/npm run build/);
    expect(first).toMatch(/mkdir -p \/out[^\n]*npm pack/);
    const early = all.slice(0, -1).flat().join("\n");
    expect(early).toMatch(/npm ci --omit=dev/);
  });

  it("uses one pinned base image", () => {
    const froms = all.map((s) => s[0] ?? "");
    expect(froms.every((f) => /node:22-bookworm-slim/.test(f) && !/:latest/.test(f))).toBe(true);
  });

  it("runs as a non-root user, set after the last RUN", () => {
    const users = last.filter((l) => l.startsWith("USER "));
    expect(users).toHaveLength(1);
    expect(users[0]).not.toMatch(/^USER (root|0)\b/);
    const lastRun = last.map((l, i) => (l.startsWith("RUN ") ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    expect(last.indexOf(users[0] ?? "")).toBeGreaterThan(lastRun);
  });

  it("sets the container environment and a health check", () => {
    expect(lastText).toMatch(/SCF_CONTAINER=1/);
    expect(lastText).toMatch(/SCF_HOME=\/data(\s|$)/m);
    expect(lastText).toMatch(/CODEX_HOME=\/data\//);
    expect(lastText).toMatch(/HEALTHCHECK .*"scf", "live"/);
  });

  it("copies into the final stage only from other stages", () => {
    const copies = last.filter((l) => l.startsWith("COPY "));
    expect(copies.length).toBeGreaterThan(0);
    expect(copies.every((l) => l.includes("--from="))).toBe(true);
  });

  it("has no compilers or test tools in the final stage", () => {
    expect(lastText).not.toMatch(/build-essential|\bgcc\b|g\+\+|\bmake\b|python3|vitest|typescript|npm run build/);
  });

  it("has no secret-looking ENV or ARG names", () => {
    const names = all.flat().filter((l) => /^(ENV|ARG) /.test(l))
      .flatMap((l) => l.replace(/^(ENV|ARG) /, "").split(/\s+/).map((kv) => kv.split("=")[0] ?? ""));
    expect(names.filter((n) => SECRETISH.test(n))).toEqual([]);
  });

  it("holds no Claude Code and carries the licence labels and notices", () => {
    expect(all.flat().filter((l) => /claude|anthropic/i.test(l))).toEqual([]);
    expect(lastText).toContain('org.opencontainers.image.licenses="FSL-1.1-MIT"');
    expect(lastText).toContain('com.spaghetti-code-foundry.licenses="/usr/share/licenses/scf"');
    const notices = last.findIndex((l) => l.startsWith("RUN ") && l.includes("--mount=type=bind,source=images/run/notices.sh") && l.endsWith("notices.sh server"));
    expect(notices).toBeGreaterThan(-1);
    expect(notices).toBeLessThan(last.findIndex((l) => l.startsWith("USER ")));
  });

  it("starts through tini", () => {
    expect(lastText).toMatch(/ENTRYPOINT \["\/usr\/bin\/tini", "--", "scf"\]/);
  });
});

describe(".dockerignore", () => {
  const rules = read(".dockerignore").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));

  it("keeps out the repository, dependencies, secrets and tests", () => {
    for (const r of [".git", "node_modules", ".env*", "scf-credential-key*", "tests"]) {
      expect(rules).toContain(r);
    }
  });

  it("keeps every file of package.json files except dist", () => {
    const files = (JSON.parse(read("package.json")) as { files: string[] }).files;
    const dropped = files.filter((f) => f !== "dist").filter((f) => {
      const ignored = rules.filter((r) => !r.startsWith("!")).some((r) => {
        const base = r.replace(/\/\*$/, "");
        return f === base || f.startsWith(`${base}/`);
      });
      const brought = rules.filter((r) => r.startsWith("!")).some((r) => {
        const keep = r.slice(1).replace(/\/$/, "");
        return f === keep || f.startsWith(`${keep}/`);
      });
      return ignored && !brought;
    });
    expect(dropped).toEqual([]);
  });
});

describe("compose.yaml", () => {
  it("has one service with one volume at /data", () => {
    expect(Object.keys(compose.services)).toHaveLength(1);
    expect(svc?.volumes).toHaveLength(1);
    // `${SCF_DATA:-scf-data}`: the named volume unless SCF_DATA (a folder, for run containers) is set
    const [name, target] = (svc?.volumes[0] ?? "").replace("${SCF_DATA:-", "").replace("}", "").split(":");
    expect(target).toBe("/data");
    expect(Object.keys(compose.volumes)).toContain(name);
  });

  it("gets the key from a file secret, not the environment", () => {
    expect(svc?.secrets).toContain("scf-credential-key");
    const secret = compose.secrets["scf-credential-key"];
    expect(secret?.file).toBeTruthy();
    expect(secret).not.toHaveProperty("environment");
    const env = Object.keys(svc?.environment ?? {});
    expect(env.filter((n) => SECRETISH.test(n) || n === "SCF_CREDENTIAL_KEY_FILE")).toEqual([]);
  });

  it("binds every port to 127.0.0.1", () => {
    expect(svc?.ports.length).toBeGreaterThan(0);
    expect(svc?.ports.every((p) => p.startsWith("127.0.0.1:"))).toBe(true);
  });

  it("waits longer than the stop grace time", () => {
    const grace = Number.parseInt(svc?.environment.SCF_STOP_GRACE_SECONDS ?? "", 10);
    const seconds = Number.isNaN(grace) ? DEFAULT_STOP_GRACE_SECONDS : grace;
    expect(Number.parseInt(svc?.stop_grace_period ?? "0", 10)).toBeGreaterThan(seconds);
  });

  it("names the image by tag, never latest", () => {
    // built locally (#1461) from the published image of the same tag, plus Claude Code
    expect(svc?.image).toMatch(/^scf-server:\$\{SCF_IMAGE_TAG/);
    expect(svc?.image).not.toMatch(/:latest$/);
    expect(read("images/local/server.Dockerfile")).toMatch(/^FROM ghcr\.io\/melomar-it\/spaghetti-code-foundry:\$\{SCF_IMAGE_TAG\}$/m);
  });
});

describe("image workflow", () => {
  interface Step { name?: string; run?: string; if?: string; env?: Record<string, string>; with?: Record<string, unknown>; uses?: string }
  const wf = parse(read(".github/workflows/image.yml")) as {
    on: { push: { tags: string[] } };
    permissions: Record<string, string>;
    jobs: { image: { permissions: Record<string, string>; env: Record<string, string>; steps: Step[] } };
  };
  const job = wf.jobs.image;

  it("runs for version tags with the smallest permissions", () => {
    expect(wf.on.push.tags).toEqual(["v*.*.*"]);
    expect(wf.permissions).toEqual({});
    expect(job.permissions).toEqual({ contents: "read", packages: "write" });
  });

  it("has no expression inside a run script", () => {
    const runs = job.steps.map((s) => s.run ?? "");
    expect(runs.filter((r) => r.includes("${{"))).toEqual([]);
  });

  it("checks the tag against package.json", () => {
    expect(job.steps.some((s) => /package\.json/.test(s.run ?? "") && /\$TAG/.test(s.run ?? ""))).toBe(true);
  });

  it("fails closed when the registry check fails for another reason", () => {
    const guard = job.steps.find((s) => s.name?.startsWith("Guard"))?.run ?? "";
    expect(guard).toMatch(/MANIFEST_UNKNOWN/);
    expect(guard).toMatch(/exit 1/);
    expect(guard).not.toMatch(/\|\|\s*echo/);
  });

  it("runs the smoke container with the gateway trusted, as compose does", () => {
    const smoke = job.steps.find((s) => s.name === "Smoke test")?.run ?? "";
    expect(smoke).toMatch(/-e SCF_TRUST_GATEWAY=1/);
    expect(smoke).toMatch(/-p 127\.0\.0\.1:4777:4777/);
  });

  describe("smoke test chain (#1416)", () => {
    const stepOf = () => job.steps.find((s) => s.name === "Smoke test") as Step & { "timeout-minutes"?: number };
    const smoke = () => stepOf().run ?? "";

    it("checks setup through the published port, in order", () => {
      const s = smoke();
      const at = ['"setupNeeded":true', "/api/setup", '= 201', '"setupNeeded":false'].map((p) => s.indexOf(p));
      expect(at.every((i) => i >= 0)).toBe(true);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
      expect(s).toContain("container: requests from");
    });

    it("runs the peer check in a named second container with the script mounted read-only", () => {
      const line = smoke().split("\n").find((l) => l.includes("--name scf-smoke-peer")) ?? "";
      expect(line).toMatch(/^\s*timeout -k \d+ \d+ docker run /);
      expect(line).toContain("scripts/image-peer-check.mjs:/tmp/peer-check.mjs:ro");
      expect(smoke()).toContain("--entrypoint node scf:smoke /tmp/peer-check.mjs");
    });

    it("bounds startup and cleanup", () => {
      const s = smoke();
      expect(stepOf()["timeout-minutes"]).toBeGreaterThan(0);
      const cleanup = /cleanup\(\) \{([\s\S]*?)\n\s*\}/.exec(s)?.[1] ?? "";
      expect(cleanup).toContain("scf-smoke-peer");
      expect(cleanup).toContain("scf-smoke ");
      expect(cleanup).toContain("volume rm -f scf-smoke-data");
      expect(s.indexOf("trap cleanup EXIT")).toBeGreaterThan(0);
      expect(s.indexOf("trap cleanup EXIT")).toBeLessThan(s.indexOf("docker run -d"));
      const lines = s.split("\n").map((l) => l.trim());
      const curls = lines.filter((l) => /(^|[ (])curl /.test(l));
      expect(curls.length).toBeGreaterThanOrEqual(4);
      expect(curls.filter((l) => !l.includes("--max-time"))).toEqual([]);
      const docker = lines.filter((l) => /(^|[ (])docker (run|inspect|logs|exec|stop|rm)\b/.test(l) && !l.startsWith("#"));
      expect(docker.filter((l) => !/timeout -k \d+ \d+ docker /.test(l))).toEqual([]);
    });

    it("uses a random password that is never printed", () => {
      const s = smoke();
      expect(s).toContain("pw=$(openssl rand -hex 16)");
      expect(s).not.toMatch(/echo[^\n]*\$pw/);
      expect(s.split("\n").filter((l) => l.includes("$pw")).length).toBe(1);
    });
  });

  it("guards against replacing a published tag before pushing", () => {
    expect(job.steps.some((s) => /imagetools inspect/.test(s.run ?? ""))).toBe(true);
    const push = job.steps.find((s) => s.name === "Push");
    expect(push?.if).toMatch(/guard\.outputs\.exists != 'true'/);
    expect(push?.uses).toBeUndefined();
    expect(push?.run).toContain("skopeo copy --all --preserve-digests");
    expect(push?.run).toContain('"docker://$IMAGE:$VERSION"');
  });

  it("builds both platforms into a local registry, then checks and scans both before the push", () => {
    const names = job.steps.map((s) => s.name ?? "");
    const build = job.steps.find((s) => s.name?.startsWith("Build"));
    expect(String(build?.with?.platforms)).toBe("linux/amd64,linux/arm64");
    expect(build?.with?.tags).toBe("localhost:5000/scf-server:candidate");
    const push = names.indexOf("Push");
    for (const n of ["Check what the image holds", "Scan"]) {
      const s = job.steps.find((x) => x.name === n);
      expect(names.indexOf(n), n).toBeGreaterThan(names.indexOf(build?.name ?? ""));
      expect(names.indexOf(n), n).toBeLessThan(push);
      expect(s?.if, n).toMatch(/guard\.outputs\.exists != 'true'/);
      expect(s?.run, n).toContain("$PLATFORMS");
      expect(s?.run, n).toContain("exit $failed");
    }
    const check = job.steps.find((s) => s.name === "Check what the image holds");
    expect(check?.run).toContain('IMAGE_NAME="server $p" node scripts/image-contents.mjs');
    expect(job.env.PLATFORMS).toBe("linux/amd64 linux/arm64");
    const scan = job.steps.find((s) => s.name === "Scan");
    expect(scan?.run).toContain("node scripts/image-publish.mjs scan");
    expect(job.env.TRIVY_IMAGE).toMatch(/:\d+\.\d+\.\d+$/);
  });

  it("does not smoke-test Claude Code", () => {
    const smoke = job.steps.find((s) => s.name === "Smoke test")?.run ?? "";
    expect(smoke).toContain('"git --version" "gh --version" "codex --version"');
    expect(smoke).not.toContain("claude");
  });

  it("uses the token only in the env of the login step", () => {
    const withSecret = job.steps.filter((s) => JSON.stringify(s).includes("secrets."));
    expect(withSecret.map((s) => s.name)).toEqual(["Log in to GHCR"]);
    expect(withSecret[0]?.env?.REGISTRY_TOKEN).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(Object.keys(job.env).filter((k) => /TOKEN/.test(k))).toEqual([]);
  });

  it("publishes to the project image name", () => {
    expect(job.env.IMAGE).toMatch(/^ghcr\.io\/melomar-it\/spaghetti-code-foundry$/);
  });
});
