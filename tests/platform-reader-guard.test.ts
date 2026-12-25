import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RepoRecord } from "../src/auth/repos.js";
import { KeyError } from "../src/credentials/keychain.js";
import { addCredential, readSecret } from "../src/credentials/store.js";
import { ghPermissionReader } from "../src/server/platform-access.js";
import { fakeKeychain, fakeToken, type FakeKeychain } from "./helpers/keychain.js";

// The reader's own wiring (warm-up, guard) on the real credential store and a fake Keychain; the repository record, the sign-in
// preparation and GitHub itself are stand-ins.
const fake = vi.hoisted(() => ({ current: undefined as unknown, prepare: async (): Promise<unknown> => ({}) }));
vi.mock("../src/auth/repos.js", async (orig) => ({ ...(await orig<object>()), getRepo: () => fake.current }));
vi.mock("../src/queue/gh-identity.js", () => ({ repoGhIdentity: () => ({ prepare: () => fake.prepare(), dispose: () => undefined }) }));
vi.mock("../src/github.js", async (orig) => ({ ...(await orig<object>()), withGhEnv: async (_s: unknown, f: () => Promise<unknown>) => f() }));
vi.mock("../src/stories/store.js", async (orig) => ({ ...(await orig<object>()), storeFor: () => ({ permission: async () => "write" }) }));

const OWNER = "11111111-1111-4111-8111-111111111111";
const rec = (method: string) => ({ id: "aaaaaaaa-0000-4000-8000-000000000001", owner: OWNER, url: "https://github.com/acme/app", method, added: "2026-01-01T00:00:00.000Z" }) as unknown as RepoRecord;

let kc: FakeKeychain;
// one Keychain for the file: the credential file (and its key) of the data folder stays between the tests
beforeAll(() => {
  kc = fakeKeychain();
});
afterAll(() => {
  kc.remove();
});

describe("ghPermissionReader and the blocking Keychain call (#1711)", () => {
  // the first test runs before any key is warm (a warmed key stays for 30 s)
  it("fails a preparation that reads a credential the reader did not warm, instead of blocking", async () => {
    const c = addCredential({ userId: OWNER, type: "token", name: "t", secret: fakeToken() }, { ownerOk: () => true });
    fake.current = rec("none"); // no warm-up for this method ...
    fake.prepare = async () => readSecret(OWNER, c.id); // ... but the preparation reads a credential at once
    const before = kc.calls().length;
    await expect(ghPermissionReader(() => ({}) as never)(rec("none"), "acme/app", "ann-gh")).rejects.toBeInstanceOf(KeyError);
    expect(kc.calls().length).toBe(before); // the Keychain was not called, blocking or not
  });

  it("warms the key for the current method, even when the queued record had another one", async () => {
    const c = addCredential({ userId: OWNER, type: "token", name: "t2", secret: fakeToken() }, { ownerOk: () => true });
    fake.current = rec("github-token"); // changed since the record was queued
    fake.prepare = async () => readSecret(OWNER, c.id);
    await expect(ghPermissionReader(() => ({}) as never)(rec("none"), "acme/app", "ann-gh")).resolves.toBe("write");
  });
});
