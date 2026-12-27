import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isAuthError, isQuotaError, isTransientError } from "../src/agents/targets.js";
import type { UserIo } from "../src/auth/cli.js";
import { CONNECTORS_OWNER, connectorCredentialCommand, listConnectorCredentials, readConnectorSecret, removeConnectorSecret, setConnectorSecret } from "../src/connectors/credentials.js";
import { redactText, resetRedactCache } from "../src/credentials/redact.js";
import { CredentialError, listCredentials } from "../src/credentials/store.js";
import { adminCredentialList } from "../src/server/api-credentials.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const SECRET = "placeholder-secret-one";
let tmp: string;
let saved: string | undefined;
let kc: FakeKeychain;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "connector-cred-"));
  saved = process.env.FACTORY_HOME;
  process.env.FACTORY_HOME = join(tmp, "home");
  kc = fakeKeychain();
});
afterEach(() => {
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

function io(o: { tty?: boolean; stdin?: string[] } = {}): UserIo & { lines: string[]; asked: number } {
  const lines: string[] = [];
  const stdin = [...(o.stdin ?? [])];
  const state = { lines, asked: 0 };
  return Object.assign(state, {
    isTTY: Boolean(o.tty),
    ask: async () => "",
    askHidden: async () => {
      state.asked++;
      return stdin.shift() ?? "";
    },
    readStdinLine: async () => {
      state.asked++;
      return stdin.shift();
    },
    out: (line: string) => void lines.push(line),
  });
}

describe("the connector secret store", () => {
  it("stores a token of the connectors owner under the config name, and lists it without the secret", () => {
    const made = setConnectorSecret("jira-token", SECRET);
    expect(made.type).toBe("token");
    expect(made.name).toBe("jira-token");
    expect(listCredentials(CONNECTORS_OWNER).map((c) => c.name)).toEqual(["jira-token"]);
    const listed = listConnectorCredentials();
    expect(JSON.stringify(listed)).not.toContain(SECRET);
    expect(listed[0]).not.toHaveProperty("secret");
  });

  it("refuses a duplicate, a bad name and a short secret, and the message holds none of the input", () => {
    setConnectorSecret("jira-token", SECRET);
    expect(() => setConnectorSecret("jira-token", "another-secret-two")).toThrow(/remove it first with scf credential connector-remove/);
    const bad = (fn: () => unknown): CredentialError => {
      try {
        fn();
      } catch (e) {
        if (e instanceof CredentialError) return e;
      }
      throw new Error("no CredentialError");
    };
    const name = bad(() => setConnectorSecret("a\nb", SECRET));
    expect(name.code).toBe("bad-name");
    const short = bad(() => setConnectorSecret("ok", "short"));
    expect(short.code).toBe("bad-secret");
    expect(short.message).not.toContain("short");
  });

  it("removes an entry by name; an unknown name removes nothing", () => {
    setConnectorSecret("jira-token", SECRET);
    expect(removeConnectorSecret("nope").removed).toBe(0);
    expect(removeConnectorSecret("jira-token").removed).toBe(1);
    expect(listConnectorCredentials()).toEqual([]);
  });

  it("a repeat after a failed old-key delete cleans the old keys and reports what is left", () => {
    setConnectorSecret("jira-token", SECRET);
    kc.fail("delete");
    try {
      expect(removeConnectorSecret("jira-token")).toMatchObject({ removed: 1 });
      expect(removeConnectorSecret("jira-token").oldKeysLeft).toBeGreaterThan(0);
      const again = removeConnectorSecret("jira-token");
      expect(again.removed).toBe(0);
      expect(again.oldKeysLeft).toBeGreaterThan(0);
    } finally {
      kc.fail();
    }
    expect(removeConnectorSecret("jira-token")).toEqual({ removed: 0, keyId: null, oldKeysLeft: 0 });
    expect(kc.items()).toEqual({});
  });

  it("reads a stored secret, and names the connector and the config name when it is not stored", () => {
    setConnectorSecret("jira-token", SECRET);
    expect(readConnectorSecret("jira", "jira-token")).toEqual({ secret: SECRET });
    const missing = readConnectorSecret("jira", "other-token");
    expect(missing).toMatchObject({ refused: expect.stringContaining("[connector-credential]") });
    expect("refused" in missing && missing.refused).toContain('"other-token"');
    expect("refused" in missing && missing.refused).toContain("scf credential connector-set other-token");
  });

  it("gives [connector-credential-locked] when the store cannot be read, and never the secret", () => {
    setConnectorSecret("jira-token", SECRET);
    resetRedactCache();
    kc.fail("find");
    const r = readConnectorSecret("jira", "jira-token");
    expect("refused" in r && r.refused).toContain("[connector-credential-locked]");
    expect("refused" in r && r.refused).not.toContain(SECRET);
    expect("busy" in r).toBe(false);
  });

  it("is busy, in words the step's retry takes, while another scf process holds the store, and reads the secret once it is free", () => {
    setConnectorSecret("jira-token", SECRET);
    // another live process holds the auth lock (the lock waits its own 2 s before it gives up)
    const lock = join(process.env.FACTORY_HOME!, "auth.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), String(process.ppid));
    let busy: ReturnType<typeof readConnectorSecret>;
    try {
      busy = readConnectorSecret("jira", "jira-token");
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
    if (!("refused" in busy)) throw new Error("expected a refusal");
    expect(busy.busy).toBe(true);
    expect(busy.refused).toContain("[connector-credential-busy]");
    expect(busy.refused).not.toContain(SECRET);
    // the retry loop of the step (agents/run.ts) takes it as a brief outage, not as a quota or a sign-in problem
    expect(isTransientError(busy.refused, busy.refused)).toBe(true);
    expect(isQuotaError(busy.refused, busy.refused)).toBe(false);
    expect(isAuthError(busy.refused, busy.refused)).toBe(false);
    expect(readConnectorSecret("jira", "jira-token")).toEqual({ secret: SECRET });
  });

  it("keeps hiding a secret it has read, also after the entry is removed", () => {
    setConnectorSecret("jira-token", SECRET);
    readConnectorSecret("jira", "jira-token");
    removeConnectorSecret("jira-token");
    expect(redactText(`auth=${SECRET}`)).toBe("auth=[redacted]");
  });

  it("labels the entries in the admin list with the Foundry owner", () => {
    setConnectorSecret("jira-token", SECRET);
    const rows = adminCredentialList();
    expect(rows.map((r) => [r.name, r.ownerName])).toEqual([["jira-token", "connectors (Foundry)"]]);
    expect(JSON.stringify(rows)).not.toContain(SECRET);
  });
});

describe("scf credential connector-…", () => {
  it("sets from stdin, lists and removes, with exit codes and no line that holds the secret", async () => {
    const set = io({ stdin: [SECRET] });
    expect(await connectorCredentialCommand(["connector-set", "jira-token"], set)).toBe(0);
    const list = io();
    expect(await connectorCredentialCommand(["connector-list"], list)).toBe(0);
    expect(list.lines.join("\n")).toMatch(/^jira-token {2}fingerprint [0-9a-f]{16} {2}last used never$/);
    const again = io({ stdin: [SECRET] });
    await expect(connectorCredentialCommand(["connector-set", "jira-token"], again)).rejects.toThrow(CredentialError);
    const gone = io();
    expect(await connectorCredentialCommand(["connector-remove", "jira-token"], gone)).toBe(0);
    expect(await connectorCredentialCommand(["connector-remove", "jira-token"], gone)).toBe(0);
    expect(gone.lines[1]).toContain("there is no connector credential");
    for (const line of [...set.lines, ...list.lines, ...gone.lines]) expect(line).not.toContain(SECRET);
  });

  it("a repeated connector-remove after a failed old-key delete still names the old keys, and exits 0 once it works", async () => {
    await connectorCredentialCommand(["connector-set", "jira-token"], io({ stdin: [SECRET] }));
    kc.fail("delete");
    const first = io();
    const second = io();
    try {
      expect(await connectorCredentialCommand(["connector-remove", "jira-token"], first)).toBe(1);
      expect(await connectorCredentialCommand(["connector-remove", "jira-token"], second)).toBe(1);
    } finally {
      kc.fail();
    }
    expect(second.lines.join("\n")).toContain("there is no connector credential");
    expect(second.lines.join("\n")).toContain("old key(s) are still");
    const fixed = io();
    expect(await connectorCredentialCommand(["connector-remove", "jira-token"], fixed)).toBe(0);
    for (const line of [...first.lines, ...second.lines, ...fixed.lines]) expect(line).not.toContain(SECRET);
  });

  it("asks hidden on a terminal, and refuses an empty secret", async () => {
    const tty = io({ tty: true, stdin: [SECRET] });
    expect(await connectorCredentialCommand(["connector-set", "a-token"], tty)).toBe(0);
    expect(tty.asked).toBe(1);
    await expect(connectorCredentialCommand(["connector-set", "b-token"], io())).rejects.toThrow(/no secret on stdin/);
  });

  it("checks the syntax before it reads anything", async () => {
    for (const args of [[], ["connector-set"], ["connector-set", "a", "b"], ["connector-list", "x"], ["connector-remove"], ["connector-other", "a"]]) {
      const i = io({ stdin: [SECRET] });
      await expect(connectorCredentialCommand(args, i)).rejects.toThrow(/usage: scf credential/);
      expect(i.asked).toBe(0);
    }
  });
});
