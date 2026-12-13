import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { forbiddenPaths, main, normalizePath } from "../scripts/image-contents.mjs";

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const IMAGES = readdirSync(new URL("../images/run", import.meta.url))
  .filter((f) => f.endsWith(".Dockerfile")).map((f) => f.replace(/\.Dockerfile$/, "")).sort(byText);

interface Parsed { preamble: string[]; stages: string[][] }

/** Dockerfile instructions: join `\` continuations, drop comments; lines before the first FROM and one list per stage. */
function parseDockerfile(name: string): Parsed {
  const lines = read(`images/run/${name}.Dockerfile`).replace(/\\\n/g, " ").split("\n")
    .map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
  const parsed: Parsed = { preamble: [], stages: [] };
  for (const l of lines) {
    if (l.startsWith("FROM ")) parsed.stages.push([]);
    (parsed.stages[parsed.stages.length - 1] ?? parsed.preamble).push(l);
  }
  return parsed;
}

const files = new Map(IMAGES.map((n) => [n, parseDockerfile(n)]));
const lastOf = (n: string): string[] => files.get(n)?.stages.at(-1) ?? [];
const allLines = (n: string): string[] => [...(files.get(n)?.preamble ?? []), ...(files.get(n)?.stages.flat() ?? [])];

const versions = new Map(read("images/run/versions.env").split("\n").filter((l) => l.trim() !== "" && !l.startsWith("#"))
  .map((l): [string, string] => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

describe("images/run", () => {
  it("has the base and the four layers", () => {
    expect(IMAGES).toEqual(["base", "browser", "go", "java", "python"]);
  });
});

describe("versions.env", () => {
  const lines = read("images/run/versions.env").split("\n").filter((l) => l.trim() !== "" && !l.startsWith("#"));
  const argNames = (n: string): string[] => allLines(n).filter((l) => l.startsWith("ARG ")).map((l) => l.slice(4).trim());

  it("holds NAME=value lines, unique, none latest", () => {
    for (const l of lines) expect(l).toMatch(/^[A-Z][A-Z0-9_]*=[0-9A-Za-z._+-]+$/);
    expect(new Set(versions.keys()).size).toBe(lines.length);
    expect([...versions.values()].filter((v) => v === "latest")).toEqual([]);
    expect([...versions.keys()].sort(byText)).toEqual([
      "CODEX_VERSION", "GH_SHA256_AMD64", "GH_SHA256_ARM64", "GH_VERSION", "GIT_VERSION", "GO_VERSION", "JAVA_VERSION", "NODE_VERSION", "PLAYWRIGHT_VERSION", "PYTHON_VERSION",
    ]);
  });
  it("lists every ARG without a default, except BASE_IMAGE", () => {
    for (const n of IMAGES) {
      for (const a of argNames(n)) {
        if (a.startsWith("BASE_IMAGE")) continue;
        expect(a, `${n}: ARG ${a}`).not.toContain("=");
        expect(versions.has(a), `${n}: ${a} is in versions.env`).toBe(true);
      }
    }
  });
  it("is used by at least one Dockerfile for every key", () => {
    const used = new Set(IMAGES.flatMap(argNames));
    expect([...versions.keys()].filter((k) => !used.has(k))).toEqual([]);
  });
});

describe("FROM lines", () => {
  const froms = (n: string): string[] => (files.get(n)?.stages ?? []).map((s) => s[0] ?? "");

  it("never use latest and tag external images with a version argument", () => {
    for (const n of IMAGES) {
      for (const f of froms(n)) {
        expect(f).not.toContain(":latest");
        if (!f.startsWith("FROM ${BASE_IMAGE}")) expect(f, `${n}: ${f}`).toMatch(/:[^\s]*\$\{[A-Z]+_VERSION\}/);
      }
    }
  });
  it("end every layer on the base image, declared before the first FROM", () => {
    for (const n of IMAGES.filter((i) => i !== "base")) {
      expect(froms(n).at(-1), n).toBe("FROM ${BASE_IMAGE}");
      expect(files.get(n)?.preamble.some((l) => l.startsWith("ARG BASE_IMAGE=")), n).toBe(true);
    }
  });
  it("build the base on the pinned node image only", () => {
    expect(froms("base").every((f) => /^FROM node:\$\{NODE_VERSION\}-bookworm-slim( AS [a-z-]+)?$/.test(f))).toBe(true);
  });
});

describe("base image", () => {
  const text = lastOf("base").join("\n");
  it("installs git, gh and Codex at the pinned versions", () => {
    expect(text).toContain("git=1:${GIT_VERSION}-*");
    // gh comes from its release page, where old versions stay, checked against the pinned hash
    const all = allLines("base").join("\n");
    expect(all).toContain("releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${arch}.deb");
    expect(all).toContain("sha256sum -c -");
    expect(text).toContain("/scf-gh.deb");
    expect(text).toContain("@openai/codex@${CODEX_VERSION}");
  });
  it("holds no tool of a layer, no curl and no compiler", () => {
    expect(text).not.toMatch(/openjdk|temurin|python|golang|\/usr\/local\/go|playwright|chromium|curl|build-essential|\bgcc\b/);
  });
  it("never names Claude Code in any run Dockerfile instruction", () => {
    for (const n of IMAGES) expect(allLines(n).filter((l) => /claude|anthropic/i.test(l)), n).toEqual([]);
  });
  it("says in its header that a new tool needs a reason in the pull request", () => {
    expect(read("images/run/base.Dockerfile")).toMatch(/new tool here needs a reason in the pull request/);
  });
});

describe("layers", () => {
  it("get their tool from the right place", () => {
    expect(lastOf("java").join("\n")).toContain("COPY --from=jdk /opt/java/openjdk");
    const go = lastOf("go").join("\n");
    expect(go).toContain("COPY --from=go /usr/local/go");
    expect(go).toContain("GOTOOLCHAIN=local");
    const py = lastOf("python").join("\n");
    expect(py).toContain("python3=${PYTHON_VERSION}");
    expect(py).toContain("PIP_NO_CACHE_DIR=1");
    const br = lastOf("browser").join("\n");
    expect(br).toContain("playwright@${PLAYWRIGHT_VERSION}");
    expect(br).toContain("--only-shell chromium");
  });
});

describe("rules for every run Dockerfile", () => {
  it("end as user node, after the last RUN", () => {
    for (const n of IMAGES) {
      const last = lastOf(n);
      const users = last.filter((l) => l.startsWith("USER "));
      const lastUser = users.at(-1) ?? "";
      expect(lastUser, n).toBe("USER node");
      const lastRun = last.reduce((acc, l, i) => (l.startsWith("RUN ") ? i : acc), -1);
      expect(last.lastIndexOf(lastUser), n).toBeGreaterThan(lastRun);
    }
  });
  it("clean the apt lists and the npm cache in the same RUN", () => {
    for (const n of IMAGES) {
      for (const l of lastOf(n).filter((x) => x.startsWith("RUN "))) {
        if (l.includes("apt-get install")) expect(l, n).toContain("rm -rf /var/lib/apt/lists/*");
        if (l.includes("npm install")) expect(l, n).toContain("npm cache clean --force");
        if (l.includes("pip install")) expect(l, n).toContain("--no-cache-dir");
      }
    }
  });
  it("have no ADD and copy only from other stages", () => {
    for (const n of IMAGES) {
      expect(allLines(n).filter((l) => l.startsWith("ADD ")), n).toEqual([]);
      expect(lastOf(n).filter((l) => l.startsWith("COPY ")).every((l) => l.includes("--from=")), n).toBe(true);
    }
  });
  it("have no secret-looking ENV or ARG names", () => {
    for (const n of IMAGES) {
      const names = allLines(n).filter((l) => /^(ENV|ARG) /.test(l))
        .flatMap((l) => l.replace(/^(ENV|ARG) /, "").split(/\s+/).map((kv) => kv.split("=")[0] ?? ""));
      expect(names.filter((x) => /KEY|TOKEN|SECRET|PASSWORD/i.test(x)), n).toEqual([]);
    }
  });
});

describe("licence notices", () => {
  const notices = read("images/run/notices.sh");
  const LABEL = 'com.spaghetti-code-foundry.licenses="/usr/share/licenses/scf"';

  it("labels every image with the folder notices.sh writes to", () => {
    expect(notices).toContain("dest=/usr/share/licenses/scf");
    for (const n of IMAGES) expect(lastOf(n).some((l) => l.startsWith("LABEL ") && l.includes(LABEL)), n).toBe(true);
  });
  it("runs notices.sh with its own image name through a bind mount, before the final USER node", () => {
    for (const n of IMAGES) {
      const last = lastOf(n);
      const at = last.findIndex((l) => l.startsWith("RUN --mount=type=bind,source=notices.sh,") && l.endsWith(` sh /tmp/scf-notices.sh ${n}`));
      expect(at, n).toBeGreaterThan(-1);
      expect(at, n).toBeLessThan(last.lastIndexOf("USER node"));
      expect(last.slice(0, at).some((l) => l === "USER root") || n === "base" || n === "python" || n === "browser", n).toBe(true);
    }
  });
  it("upgrades the Debian packages in the base", () => {
    expect(lastOf("base").join("\n")).toContain("apt-get upgrade -y");
  });
  it("stops on errors, never overwrites and fails without a Debian notice", () => {
    expect(notices).toMatch(/^set -eu$/m);
    expect(notices).toMatch(/\[ ! -e /);
    expect(notices).toMatch(/exit 1/);
    expect(notices).not.toMatch(/\bcp [^\n]*(\/etc|\/usr\/bin)/);
  });
  it("matches every licence file of the bundled fonts", () => {
    const patterns = [...notices.matchAll(/-iname '([^']+)'/g)].map((m) => m[1] ?? "");
    expect(patterns.length).toBeGreaterThan(0);
    const regexes = patterns.map((p) => new RegExp(`^${p.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i"));
    const fonts = readdirSync(new URL("../ui/layouts/fonts", import.meta.url)).filter((f) => !f.endsWith(".ttf"));
    expect(fonts.sort(byText)).toEqual(["DejaVu-LICENSE.txt", "NotoSerif-OFL.txt", "OpenSans-OFL.txt"]);
    for (const f of fonts) expect(regexes.some((r) => r.test(f)), f).toBe(true);
  });
});

interface Step { name?: string; run?: string; env?: Record<string, string> }
interface Workflow { jobs: Record<string, { env: Record<string, string>; steps: Step[] }> }

describe("run-images job", () => {
  const wf = parse(read(".github/workflows/image-budget.yml")) as Workflow;
  const job = wf.jobs["run-images"];
  const step = (prefix: string): string => job?.steps.find((s) => s.name?.startsWith(prefix))?.run ?? "";

  it("builds the images of images/run, base first", () => {
    const names = (job?.env.RUN_IMAGES ?? "").split(" ");
    expect(names[0]).toBe("base");
    expect([...names].sort(byText)).toEqual(IMAGES);
  });
  it("passes the versions file and the base image as build arguments", () => {
    const build = step("Build");
    expect(build).toContain("images/run/versions.env");
    expect(build).toContain("--build-arg BASE_IMAGE=scf-run:base");
  });
  it("checks every layer of every image before it fails", () => {
    const check = step("Check");
    for (const part of ["docker save", "tar -tf", "manifest.json", "node scripts/image-contents.mjs", "exit $failed"]) {
      expect(check).toContain(part);
    }
    expect(check).not.toMatch(/set -[a-z]*e/);
  });
  it("compares sizes with IMAGE_SIZES only and has no expression in a script", () => {
    const compareStep = job?.steps.find((s) => s.run === "node scripts/image-budget.mjs");
    expect(Object.keys(compareStep?.env ?? {})).toEqual(["IMAGE_SIZES"]);
    expect((job?.steps ?? []).filter((s) => (s.run ?? "").includes("${{"))).toEqual([]);
  });
});

describe("normalizePath", () => {
  it("strips the prefix and the slash, and turns a whiteout into the deleted file", () => {
    expect(normalizePath("./home/node/.claude/")).toBe("home/node/.claude");
    expect(normalizePath("/etc/x")).toBe("etc/x");
    expect(normalizePath("root/.ssh/.wh.id_rsa")).toBe("root/.ssh/id_rsa");
    expect(normalizePath("root/.wh..netrc")).toBe("root/.netrc");
  });
});

describe("forbiddenPaths", () => {
  const bad = [
    "usr/local/bin/claude", "opt/tools/claude", "/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js",
    "./home/node/.claude/", "home/node/.claude.json", "home/node/.codex/auth.json", "home/node/.config/gh/hosts.yml",
    "root/.git-credentials", "root/.netrc", "home/node/.npmrc", "root/.ssh/id_ed25519", "root/.ssh/id_ed25519_sk",
    "etc/ssh/ssh_host_rsa_key", "home/node/.local/share/claude/versions/1",
  ];
  it("flags each forbidden file with a reason", () => {
    for (const p of bad) {
      const found = forbiddenPaths(p);
      expect(found, p).toHaveLength(1);
      expect(found[0]?.reason, p).toBeTruthy();
    }
  });
  it("flags a file a later layer deleted", () => {
    expect(forbiddenPaths("root/.ssh/id_rsa\nusr/bin/x\nroot/.ssh/.wh.id_rsa").map((f) => f.path)).toEqual(["root/.ssh/id_rsa", "root/.ssh/id_rsa"]);
    expect(forbiddenPaths("root/.wh..netrc").map((f) => f.path)).toEqual(["root/.netrc"]);
  });
  it("lets ordinary files through", () => {
    const ok = [
      "etc/ssl/certs/ca-certificates.crt", "etc/ssl/certs/ISRG_Root_X1.pem", "root/.ssh/id_rsa.pub",
      "usr/local/lib/node_modules/@openai/codex/bin/codex.js", "usr/local/go/src/crypto/tls/testdata/example-key.pem", "usr/bin/claudette",
    ];
    expect(forbiddenPaths(ok.join("\n"))).toEqual([]);
  });
});

describe("image-contents main", () => {
  function run(input: string, name?: string) {
    const out: string[] = [];
    const err: string[] = [];
    const code = main({ env: name ? { IMAGE_NAME: name } : {}, input, out: (s) => out.push(s), err: (s) => err.push(s) });
    return { code, out: out.join(""), err: err.join("") };
  }
  it("returns 0 and the file count for a clean listing", () => {
    const r = run("usr/bin/node\netc/hosts\n", "base");
    expect(r.code).toBe(0);
    expect(r.out).toContain("base: no Claude Code, sign-in or key files (2 files)");
  });
  it("returns 1 and names each path and image", () => {
    const r = run("usr/bin/node\nusr/local/bin/claude\nroot/.netrc\n", "java");
    expect(r.code).toBe(1);
    expect(r.err).toContain("java: usr/local/bin/claude");
    expect(r.err).toContain("java: root/.netrc");
  });
  it("returns 2 for an empty listing", () => {
    expect(run("").code).toBe(2);
    expect(run(" \n\n").code).toBe(2);
  });
  it("stays fast on a very long line", () => {
    const started = performance.now();
    const r = run(`${"a/".repeat(100000)}x`);
    expect(r.code).toBe(0);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("npm's own empty .npmrc", () => {
  const run = (env: Record<string, string>, input: string) => main({ env, input, out: () => undefined, err: () => undefined });
  const builtin = "usr/local/lib/node_modules/npm/.npmrc";
  it("passes only when the caller saw it empty, and no other .npmrc ever does", () => {
    expect(run({}, builtin)).toBe(1);
    expect(run({ NPM_BUILTIN_EMPTY: "0" }, builtin)).toBe(1);
    expect(run({ NPM_BUILTIN_EMPTY: "1" }, builtin)).toBe(0);
    expect(run({ NPM_BUILTIN_EMPTY: "1" }, `${builtin}\nroot/.npmrc`)).toBe(1);
  });
});
