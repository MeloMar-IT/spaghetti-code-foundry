// The built-in OIDC plugin in the packed package (#1935, finding 3 of the #1706 review).
// npm packs a small copy that uses the real root package.json, then the plugin is loaded from the unpacked archive.
// It starts one real npm process (offline, no scripts).
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { disposeIdentity, hasIdentityRedirect } from "../src/auth/identity.js";
import { loadPlugins, type PluginRegistry } from "../src/plugins/load.js";

const SECRET = "placeholder-client-value-0001";
/** npm itself, not a wrapper that may be first on the PATH. */
const NPM = process.env.npm_execpath ?? join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");

describe.skipIf(process.platform === "win32")("OIDC plugin in the packed package", { timeout: 60_000 }, () => {
  let tmp = "";
  let install = "";
  let pack: { status: number | null; output: string } = { status: null, output: "" };
  let reg: PluginRegistry | undefined;

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "oidc-package-"));
    const stage = join(tmp, "stage");
    const out = join(tmp, "out");
    install = join(tmp, "install");
    for (const d of [stage, out, install, join(tmp, "home"), join(tmp, "cache"), join(stage, "dist")]) mkdirSync(d, { recursive: true });
    copyFileSync(resolve("package.json"), join(stage, "package.json"));
    if (existsSync(resolve(".gitignore"))) copyFileSync(resolve(".gitignore"), join(stage, ".gitignore"));
    cpSync(resolve("plugins"), join(stage, "plugins"), { recursive: true });
    for (const f of ["cli.js", "factory.js"]) writeFileSync(join(stage, "dist", f), "");
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("npm_") && k !== "INIT_CWD"));
    Object.assign(env, { HOME: join(tmp, "home"), npm_config_cache: join(tmp, "cache"), npm_config_update_notifier: "false" });
    const r = spawnSync(process.execPath, [NPM, "pack", "--offline", "--ignore-scripts", "--pack-destination", out], { cwd: stage, env, encoding: "utf8", timeout: 60_000 });
    pack = { status: r.status, output: `${r.stdout}\n${r.stderr}` };
    const tgz = readdirSync(out).filter((f) => f.endsWith(".tgz"));
    if (pack.status === 0 && tgz.length === 1) execFileSync("tar", ["-xzf", join(out, tgz[0]!), "-C", install]);
  });

  afterEach(() => {
    reg?.dispose?.();
    reg = undefined;
    disposeIdentity("none");
  });

  afterAll(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  it("the packed archive ships the OIDC plugin and no other private plugin", () => {
    expect(pack.status, pack.output).toBe(0);
    const dir = join(install, "package/plugins/oidc");
    expect(readdirSync(dir).sort((a, b) => a.localeCompare(b))).toEqual(["oidc-plugin.js", "oidc-token.js", "package.json"]);
    // the built-in SAML plugin (#2056) ships too; it is not loaded from the archive, which has no node_modules
    expect(readdirSync(join(install, "package/plugins/saml")).sort((a, b) => a.localeCompare(b))).toEqual(["package.json", "saml-cache.js", "saml-plugin.js"]);
    expect(existsSync(join(install, "package/plugins/jira"))).toBe(false);
    expect(existsSync(join(install, "package/plugins/ldap"))).toBe(false);
  });

  it("loadPlugins() loads the plugin from the unpacked package", async () => {
    const logs: string[] = [];
    const options = { issuer: "https://idp.example.invalid", client_id: "foundry-client", client_secret_name: "oidc-secret", redirect_url: "http://127.0.0.1:8080/api/identity/callback" };
    reg = await loadPlugins([{ module: join(install, "package/plugins/oidc/oidc-plugin.js"), options }], { blockedDirs: [], secret: () => SECRET, log: (m) => void logs.push(m) });
    expect(reg.problems).toEqual([]);
    expect(reg.plugins[0]).toMatchObject({ registered: [{ point: "identity", name: "identityProvider" }] });
    expect(hasIdentityRedirect()).toBe(true);
    expect(JSON.stringify(reg.plugins) + logs.join("\n")).not.toContain(SECRET);
  });
});
