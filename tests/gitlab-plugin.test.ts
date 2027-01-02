import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { rootCertificates } from "node:tls";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createUser } from "../src/auth/users.js";
import { suppliedCodePlatform } from "../src/code-platforms/contract.js";
import { ConfigSchema, platformHostProblem } from "../src/config.js";
import { addCredential } from "../src/credentials/store.js";
import { loadPlugins, PluginLoadError, type PluginRegistry } from "../src/plugins/load.js";
import { suppliedWorkSource } from "../src/work-sources/contract.js";
import { gitlabHostProblem, parseGitlabOptions, readCaFile, register } from "../plugins/gitlab/gitlab-plugin.js";
import { fakeGitlab, sha } from "./fixtures/fake-gitlab.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";

const ORIGIN = "https://gitlab.example.invalid";
const TOKEN = "placeholder-credential-0001";
const PEM = rootCertificates[0]!;
const OPTS = { base_url: ORIGIN, token_secret: "gitlab-token", project: "group/app" };
const MB = 1024 * 1024;
const signal = () => new AbortController().signal;
const reasonOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a failure");
};
const messageOf = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};

describe("options", () => {
  it("accepts valid options with and without ca_file", () => {
    expect(parseGitlabOptions(OPTS)).toEqual({ origin: ORIGIN, tokenSecret: "gitlab-token", project: "group/app" });
    expect(parseGitlabOptions({ ...OPTS, ca_file: "/etc/ssl/ca.pem" })).toMatchObject({ caFile: "/etc/ssl/ca.pem" });
    expect(parseGitlabOptions({ ...OPTS, base_url: "https://gitlab.example.invalid/", project: "a/b/c/d" })).toMatchObject({ origin: ORIGIN });
  });
  it("refuses bad options with messages that hold no value", () => {
    const bad: Record<string, unknown>[] = [
      { ...OPTS, base_url: "http://gitlab.example.invalid" },
      { ...OPTS, base_url: "https://gitlab.example.invalid:8443" },
      { ...OPTS, base_url: "https://gitlab.example.invalid/path" },
      { ...OPTS, base_url: "https://leak-me-value@gitlab.example.invalid" },
      { ...OPTS, base_url: "https://gitlab.example.invalid/?leak-me-value=1" },
      { ...OPTS, base_url: "https://gitlab.example.invalid?" },
      { ...OPTS, base_url: "https://10.0.0.1" },
      { ...OPTS, base_url: "https://localhost" },
      { ...OPTS, base_url: "https://[::1]" },
      { ...OPTS, base_url: "https://GitLab.Example.invalid" },
      { ...OPTS, base_url: 5 },
      { ...OPTS, ca_file: "relative/ca.pem" },
      { ...OPTS, ca_file: "/etc/ssl/ca\u0001.pem" },
      { ...OPTS, ca_file: `/${"a".repeat(1025)}` },
      { ...OPTS, token: "leak-me-value" },
      { ...OPTS, api_token: "leak-me-value" },
      { ...OPTS, surprise: "leak-me-value" },
      { ...OPTS, token_secret: "repo:x" },
      { ...OPTS, project: "app" },
      { ...OPTS, project: "group/../app" },
      { ...OPTS, project: "group/my app" },
      { base_url: ORIGIN, token_secret: "gitlab-token" },
    ];
    for (const o of bad) {
      const msg = messageOf(() => parseGitlabOptions(o));
      expect(msg).toMatch(/^gitlab plugin: /);
      expect(msg).not.toContain("leak-me-value");
      expect(msg).not.toContain("example.invalid");
      expect(msg).not.toContain("/etc/ssl");
    }
  });
  it("keeps the host rule equal to the one of src/config.ts", () => {
    for (const h of ["gitlab.com", "git.corp.example", "Gitlab.com", "gitlab.com:8443", "-a.com", "a", "a..b", "a-.b", "a.b-"]) {
      // the plugin has the core rule, and is stricter only for IP addresses and localhost (none of these hosts)
      expect(gitlabHostProblem(h), h).toBe(platformHostProblem(h));
    }
    expect(gitlabHostProblem("localhost")).toBeDefined();
    expect(gitlabHostProblem("10.0.0.1")).toBeDefined();
    const parsed = ConfigSchema.safeParse({ github_enterprise: [{ host: "GitHub.example" }] });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain("a host name in lower case, without scheme or port");
  });
});

/** A fake file system for readCaFile: `size` is what fstat reports, `content` what read gives. */
function fakeFs(o: { content?: Buffer | string; size?: number; file?: boolean; openError?: boolean; readError?: boolean }) {
  const closed: unknown[] = [];
  const data = Buffer.from(o.content ?? "");
  let pos = 0;
  const fs = {
    open: async () => {
      if (o.openError) throw new Error("/secret/place/ca.pem");
      return 7;
    },
    fstat: async () => ({ isFile: () => o.file !== false, size: o.size ?? data.length }),
    read: async (_h: unknown, buf: Buffer, off: number, len: number) => {
      if (o.readError) throw new Error("disk");
      const n = Math.min(len, data.length - pos);
      data.copy(buf, off, pos, pos + n);
      pos += n;
      return { bytesRead: n };
    },
    close: async (h: unknown) => void closed.push(h),
  };
  return { fs, closed };
}

describe("readCaFile", () => {
  it("answers a real PEM and closes the handle", async () => {
    const f = fakeFs({ content: PEM });
    expect(await readCaFile("/ca.pem", f.fs)).toBe(PEM);
    expect(f.closed).toEqual([7]);
  });
  it("refuses what is not a PEM certificate, a file that is too large or not regular, and read errors, with a message without the path", async () => {
    const cases: { name: string; f: ReturnType<typeof fakeFs>; opened: boolean }[] = [
      { name: "text", f: fakeFs({ content: "hello" }), opened: true },
      { name: "garbage in a block", f: fakeFs({ content: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n" }), opened: true },
      { name: "fstat over 1 MB", f: fakeFs({ content: PEM, size: MB + 1 }), opened: true },
      { name: "grows past 1 MB", f: fakeFs({ content: Buffer.alloc(MB + 10, "a"), size: 10 }), opened: true },
      { name: "not a regular file", f: fakeFs({ content: PEM, file: false }), opened: true },
      { name: "read error", f: fakeFs({ content: PEM, readError: true }), opened: true },
      { name: "open error", f: fakeFs({ openError: true }), opened: false },
    ];
    for (const c of cases) {
      const e = await reasonOf(readCaFile("/secret/place/ca.pem", c.f.fs));
      expect(e.message, c.name).toBe("gitlab plugin: ca_file cannot be read or is not a PEM certificate");
      expect(c.f.closed, c.name).toHaveLength(c.opened ? 1 : 0);
    }
  });
  it("refuses a directory and a missing file on the real file system", async () => {
    expect((await reasonOf(readCaFile(resolve("tests")))).message).toContain("ca_file cannot be read");
    expect((await reasonOf(readCaFile(resolve("tests/does-not-exist.pem")))).message).not.toContain("does-not-exist");
  });
});

/** A stand-in for https.request: records the call and answers `text` after end(). */
function stubRequest(status = 200, text = "{}") {
  const calls: { url: URL; options: Record<string, unknown>; written: string[]; destroyed: boolean }[] = [];
  const request = (url: URL, options: Record<string, unknown>) => {
    const req = new EventEmitter() as EventEmitter & { write: (c: string) => void; end: () => void; destroy: (e?: Error) => void };
    const call = { url, options, written: [] as string[], destroyed: false };
    calls.push(call);
    req.write = (c) => void call.written.push(c);
    req.destroy = (e) => {
      call.destroyed = true;
      queueMicrotask(() => req.emit("error", e ?? new Error("destroyed")));
    };
    req.end = () =>
      queueMicrotask(() => {
        const res = Readable.from(text === "" ? [] : [Buffer.from(text)]) as Readable & { statusCode: number; headers: Record<string, string> };
        res.statusCode = status;
        res.headers = { "content-type": "application/json" };
        req.emit("response", res);
      });
    return req;
  };
  return { request: request as never, calls };
}

function fakeApi(options: Record<string, unknown>) {
  return { options, secret: vi.fn(() => TOKEN), workSource: vi.fn(), codePlatform: vi.fn() };
}

describe("register", () => {
  it("with ca_file sends requests through https.request with the CA, the system roots and the headers", async () => {
    const api = fakeApi({ ...OPTS, ca_file: "/etc/ca.pem" });
    const stub = stubRequest(200, JSON.stringify({ iid: 1, state: "opened" }));
    await register(api as never, { fs: fakeFs({ content: PEM }).fs, request: stub.request });
    const source = api.workSource.mock.calls[0]![0];
    expect(await source.isClosed(1, signal())).toBe(false);
    const call = stub.calls[0]!;
    expect(call.url.href).toBe(`${ORIGIN}/api/v4/projects/group%2Fapp/issues/1`);
    expect(call.options.ca).toEqual([...rootCertificates, PEM]);
    expect("rejectUnauthorized" in call.options).toBe(false);
    expect(call.options.method).toBe("GET");
    expect((call.options.headers as Record<string, string>)["private-token"]).toBe(TOKEN);
    expect(call.options.signal).toBeInstanceOf(AbortSignal);
    expect(api.codePlatform).toHaveBeenCalledOnce();
  });
  it("fails with the plugin's message when a supplied ca_file cannot be read, and registers nothing", async () => {
    const api = fakeApi({ ...OPTS, ca_file: "/etc/ca.pem" });
    const f = fakeFs({ content: "no certificate" });
    const e = await reasonOf(register(api as never, { fs: f.fs }));
    expect(e.message).toBe("gitlab plugin: ca_file cannot be read or is not a PEM certificate");
    expect(f.closed).toHaveLength(1);
    expect(api.workSource).not.toHaveBeenCalled();
    expect(api.codePlatform).not.toHaveBeenCalled();
  });
  it("without ca_file uses the global fetch and does not touch the file system", async () => {
    const fake = fakeGitlab({ origin: ORIGIN, token: TOKEN, project: "group/app", issues: [{ iid: 1, title: "t", labels: [], state: "opened" }] });
    vi.stubGlobal("fetch", fake.fetch);
    try {
      const api = fakeApi(OPTS);
      const touched = vi.fn();
      const fs = { open: touched, fstat: touched, read: touched, close: touched };
      await register(api as never, { fs });
      expect(await api.workSource.mock.calls[0]![0].isClosed(1, signal())).toBe(false);
      expect(fake.requests).toHaveLength(1);
      expect(touched).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("needs plugin API 0.9", async () => {
    const e = await reasonOf(register({ options: OPTS, workSource: () => {}, secret: () => TOKEN } as never));
    expect(e.message).toContain("needs plugin API 0.9");
  });
});

describe("through the real loader and the real credential store", () => {
  let kc: FakeKeychain;
  let admin: string;
  let reg: PluginRegistry | undefined;
  const logs: string[] = [];
  const warn = vi.spyOn(console, "warn").mockImplementation((m: unknown) => void logs.push(String(m)));
  beforeAll(async () => {
    kc = fakeKeychain();
    admin = (await createUser({ name: "Gitlab Admin", email: "gitlab-admin@example.com", password: TEST_PASSWORD, role: "admin" })).id;
    addCredential({ userId: admin, type: "token", name: "gitlab-token", secret: TOKEN });
  });
  afterAll(() => {
    warn.mockRestore();
    kc.remove();
  });
  afterEach(() => {
    reg?.dispose?.();
    reg = undefined;
    vi.unstubAllGlobals();
    logs.length = 0;
  });
  const start = async (options: Record<string, unknown> = OPTS) => {
    reg = await loadPlugins([{ module: resolve("plugins/gitlab/gitlab-plugin.js"), options }], { blockedDirs: [], log: (m) => void logs.push(m) });
    return reg;
  };

  it("registers both points, declares its needs and works through the guards", async () => {
    const fake = fakeGitlab({
      origin: ORIGIN,
      token: TOKEN,
      project: "group/app",
      issues: [{ iid: 1, title: "One", labels: ["factory"], state: "opened" }],
      pipelines: [{ id: 3, ref: "feature/x", sha: sha(2), jobs: [{ name: "test", status: "success" }] }],
    });
    vi.stubGlobal("fetch", fake.fetch);
    const r = await start();
    expect(r.plugins[0]).toMatchObject({ label: "gitlab-plugin.js", registered: [{ point: "work-source", name: "gitlab" }, { point: "code-platform", name: "gitlab" }] });
    expect(r.plugins[0]!.needs).toEqual({ settings: ["base_url", "token_secret", "project", "ca_file"], secrets: ["gitlab-token"], hosts: ["gitlab.example.invalid"] });
    expect((await suppliedWorkSource("gitlab")!.listOpen("factory", 10)).map((i) => i.id)).toEqual([1]);
    const opened = await suppliedCodePlatform("gitlab")!.openChange({ repo: "group/app", head: "feature/x", base: "main", title: "A change", body: "text" });
    expect(opened.id).toBe(1);
    expect(await suppliedCodePlatform("gitlab")!.checks("group/app", "feature/x")).toEqual([{ name: "test", state: "success" }]);
    const everything = logs.join("\n") + JSON.stringify(r.problems) + JSON.stringify(r.plugins);
    expect(everything).not.toContain(TOKEN);
  });
  it("gives a working releases group: create, upload and publish, and a malformed answer's marker reaches no log or report", async () => {
    const MARKER = "SECRET-MARKER";
    const fake = fakeGitlab({ origin: ORIGIN, token: TOKEN, project: "group/app", branches: { main: sha(1), "feature/x": sha(2) } });
    vi.stubGlobal("fetch", fake.fetch);
    const r = await start();
    const releases = suppliedCodePlatform("gitlab")!.releases!;
    expect(releases).toBeDefined();
    const dir = mkdtempSync(join(tmpdir(), "scf-gl-plugin-"));
    try {
      const file = join(dir, "notes.txt");
      writeFileSync(file, "release bytes");
      const made = await releases.createDraft("group/app", { tag: "v1.0.0", body: "notes", prerelease: false, commit: sha(2) });
      expect(made).toMatchObject({ id: "v1.0.0", draft: true });
      const asset = await releases.uploadAsset("group/app", made.id, { name: "notes.txt", file });
      expect(Buffer.from(fake.bytesAt(asset.url!)!).toString()).toBe("release bytes");
      expect((await releases.publish("group/app", made.id)).draft).toBe(false);
      expect((await releases.latest("group/app"))?.assets.map((a) => a.name)).toEqual(["notes.txt"]);
      fake.override("/releases/v1.0.0", { tag_name: "v1.0.0", description: 5, note: MARKER });
      const e = await releases.get("group/app", "v1.0.0").then(
        () => new Error("expected a failure"),
        (x: unknown) => x as Error,
      );
      expect(e.message).toContain("releases.get() failed");
      const everything = logs.join("\n") + JSON.stringify(r.problems) + JSON.stringify(r.plugins) + e.message + String(e.stack);
      expect(everything).not.toContain(MARKER);
      expect(everything).not.toContain(TOKEN);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops the start for an http address and for a relative ca_file, without the value", async () => {
    const e = await reasonOf(start({ ...OPTS, base_url: "http://gitlab.example.invalid" }));
    expect(e).toBeInstanceOf(PluginLoadError);
    expect(e.message).toContain("needs.hosts: option base_url is not an https address");
    expect(e.message).not.toContain("http://gitlab.example.invalid");
    const rel = await reasonOf(start({ ...OPTS, ca_file: "relative/ca.pem" }));
    expect(rel.message).toContain("gitlab plugin: ca_file must be an absolute path");
  });
  it("does not give an option it did not declare; the problem names the key only", async () => {
    const r = await start({ ...OPTS, token: "leak-me-value" });
    expect(r.problems).toEqual([{ plugin: "gitlab-plugin.js", reason: expect.stringContaining('option "token" is not declared') }]);
    expect(JSON.stringify(r.problems) + logs.join("\n")).not.toContain("leak-me-value");
  });
});

describe("the plugin stays outside the core", () => {
  const root = JSON.parse(readFileSync("package.json", "utf8")) as { files: string[] };
  it("is a private package with no dependencies, and is not shipped", () => {
    const pkg = JSON.parse(readFileSync("plugins/gitlab/package.json", "utf8")) as Record<string, unknown>;
    expect(pkg).toMatchObject({ private: true, type: "module", exports: "./gitlab-plugin.js" });
    expect(pkg.dependencies).toBeUndefined();
    expect(root.files.some((f) => f.includes("gitlab"))).toBe(false);
    expect((JSON.parse(readFileSync("tsconfig.build.json", "utf8")) as { include: string[] }).include).toEqual(["src"]);
  });
  it("has no GitLab code in src/", () => {
    const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    const hits = files.filter((f) => /createGitlab|api\/v4|gitlab-(plugin|client|source|platform)|PRIVATE-TOKEN/i.test(readFileSync(join("src", f), "utf8")));
    expect(hits).toEqual([]);
  });
});
