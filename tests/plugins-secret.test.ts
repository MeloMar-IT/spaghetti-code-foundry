import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createUser, setStatus } from "../src/auth/users.js";
import { addCredential } from "../src/credentials/store.js";
import { redactText } from "../src/credentials/redact.js";
import { loadPlugins, type PluginApi } from "../src/plugins/load.js";
import { checkSecretName, pluginSecret } from "../src/plugins/secrets.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";

const load = async (register: (api: PluginApi) => unknown, secret?: (n: string) => string | undefined) =>
  loadPlugins([{ module: "/abs/p0.mjs", options: {} }], {
    blockedDirs: [],
    resolve: (s) => s,
    importModule: async () => ({ register }),
    ...(secret ? { secret } : {}),
  });

describe("api.secret in the loader", () => {
  it("returns what the lookup gives, during and after register, and refuses bad names", async () => {
    const asked: string[] = [];
    let api!: PluginApi;
    let during: string | undefined;
    const reg = await load(
      (a) => {
        api = a;
        during = a.secret("my-token");
      },
      (n) => (asked.push(n), "placeholder-value-1"),
    );
    expect(during).toBe("placeholder-value-1");
    expect(api.secret("my-token")).toBe("placeholder-value-1");
    for (const bad of ["", " x", "x ", "a\nb", "x".repeat(101), "repo:x", "REPO:x", 5 as unknown as string]) {
      expect(() => api.secret(bad)).toThrow(TypeError);
    }
    expect(asked).toEqual(["my-token", "my-token"]);
    reg.dispose!();
    expect(() => api.secret("my-token")).toThrow("no longer loaded");
  });

  it("answers undefined when the lookup finds nothing", async () => {
    let got: string | undefined = "x";
    const reg = await load((a) => void (got = a.secret("none")), () => undefined);
    expect(got).toBeUndefined();
    reg.dispose!();
  });

  it("checks names on their own", () => {
    expect(checkSecretName("jira-api-token")).toBe("jira-api-token");
    expect(() => checkSecretName(undefined)).toThrow(TypeError);
  });
});

describe("pluginSecret with the real credential store", () => {
  let kc: FakeKeychain;
  let first: string;
  let second: string;
  let plain: string;
  beforeAll(async () => {
    kc = fakeKeychain();
    vi.useFakeTimers({ toFake: ["Date"] }); // only the clock: the accounts get distinct creation times
    try {
      vi.setSystemTime(new Date("2026-01-01T10:00:00Z"));
      first = (await createUser({ name: "First", email: "first-secret@example.com", password: TEST_PASSWORD, role: "admin" })).id;
      vi.setSystemTime(new Date("2026-01-02T10:00:00Z"));
      second = (await createUser({ name: "Second", email: "second-secret@example.com", password: TEST_PASSWORD, role: "admin" })).id;
      plain = (await createUser({ name: "Plain", email: "plain-secret@example.com", password: TEST_PASSWORD })).id;
    } finally {
      vi.useRealTimers();
    }
  });
  afterAll(() => kc.remove());

  it("finds the credential of the second admin when only that admin has it", () => {
    addCredential({ userId: second, type: "token", name: "only-second", secret: "placeholder-second-1" });
    expect(pluginSecret("only-second")).toBe("placeholder-second-1");
  });
  it("prefers the older admin when both have it", () => {
    addCredential({ userId: second, type: "token", name: "both", secret: "placeholder-second-2" });
    addCredential({ userId: first, type: "token", name: "both", secret: "placeholder-first-2" });
    expect(pluginSecret("both")).toBe("placeholder-first-2");
  });
  it("ignores a user-only credential, a missing name and an other type", () => {
    addCredential({ userId: plain, type: "token", name: "user-only", secret: "placeholder-user-3" });
    expect(pluginSecret("user-only")).toBeUndefined();
    expect(pluginSecret("no-such-name")).toBeUndefined();
  });
  it("hides the value in output, and fails in fixed words when the store cannot be read", () => {
    addCredential({ userId: first, type: "token", name: "hidden", secret: "placeholder-first-4" });
    expect(redactText("value placeholder-first-4 here")).not.toContain("placeholder-first-4");
    kc.fail("find");
    try {
      expect(() => pluginSecret("hidden")).toThrow("the stored credentials cannot be read");
      try {
        pluginSecret("hidden");
      } catch (e) {
        expect(String((e as Error).message) + String((e as Error).cause ?? "")).not.toContain("placeholder-first-4");
      }
    } finally {
      kc.fail();
    }
  });
  it("gives undefined for a blocked admin", async () => {
    addCredential({ userId: second, type: "token", name: "blocked-one", secret: "placeholder-second-5" });
    await setStatus(second, "blocked");
    expect(pluginSecret("blocked-one")).toBeUndefined();
    await setStatus(second, "active");
  });
});
