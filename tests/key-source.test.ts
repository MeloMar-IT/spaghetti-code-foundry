import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KeyError, NO_KEY_HELP, findMasterKeys, originText, requireMasterKey } from "../src/credentials/key-source.js";

let dir: string;
let home: string;
let docker: string;
let systemd: string;
const hex = () => randomBytes(32).toString("hex");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "key-source-"));
  home = join(dir, "data");
  docker = join(dir, "docker");
  systemd = join(dir, "systemd");
  for (const d of [home, docker, systemd]) mkdirSync(d);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function keyFile(path: string, text = hex(), mode = 0o600): string {
  writeFileSync(path, text + "\n", { mode });
  chmodSync(path, mode);
  return path;
}

const opts = (env: NodeJS.ProcessEnv = {}, platform: NodeJS.Platform = "linux") => ({ env, dockerDir: docker, home, platform });
const refusal = (fn: () => unknown): KeyError => {
  try {
    fn();
  } catch (e) {
    if (e instanceof KeyError) return e;
    throw e;
  }
  throw new Error("expected a KeyError");
};

describe("the key file", () => {
  it("is read from SCF_CREDENTIAL_KEY_FILE", () => {
    const text = hex();
    const path = keyFile(join(dir, "k"), text);
    const { current } = findMasterKeys(opts({ SCF_CREDENTIAL_KEY_FILE: path }));
    expect(current?.origin).toBe("file");
    expect(current?.key.toString("hex")).toBe(text);
    expect(originText(current!)).toContain("SCF_CREDENTIAL_KEY_FILE");
    expect(originText(current!)).not.toContain(text);
  });

  it("is refused when others can read it", () => {
    const path = keyFile(join(dir, "k"), hex(), 0o640);
    expect(refusal(() => findMasterKeys(opts({ SCF_CREDENTIAL_KEY_FILE: path }))).message).toContain("chmod 600");
  });

  it("is refused inside the data folder, also through a link", () => {
    const inside = keyFile(join(home, "k"));
    expect(refusal(() => findMasterKeys(opts({ SCF_CREDENTIAL_KEY_FILE: inside }))).message).toContain("inside the data folder");
    const link = join(dir, "link");
    symlinkSync(inside, link);
    expect(refusal(() => findMasterKeys(opts({ SCF_CREDENTIAL_KEY_FILE: link }))).message).toContain("symbolic link");
    const dirLink = join(dir, "dirlink");
    symlinkSync(home, dirLink);
    expect(refusal(() => findMasterKeys(opts({ SCF_CREDENTIAL_KEY_FILE: join(dirLink, "k") }))).message).toContain("inside the data folder");
  });

  it("must hold 64 hex digits, and the message never shows the content", () => {
    for (const text of ["ab".repeat(31) + "a", "zz".repeat(32), "", "not a key at all"]) {
      const path = keyFile(join(dir, "bad"), text);
      const e = refusal(() => findMasterKeys(opts({ SCF_CREDENTIAL_KEY_FILE: path })));
      expect(e.message).toContain("64 lowercase hexadecimal digits");
      if (text) expect(e.message).not.toContain(text);
    }
  });

  it("refuses upper-case and mixed-case hex, so the redactor hides exactly the text on disk", () => {
    for (const text of ["AB".repeat(32), "aB".repeat(32)]) {
      const path = keyFile(join(dir, "case"), text);
      const e = refusal(() => findMasterKeys(opts({ SCF_CREDENTIAL_KEY_FILE: path })));
      expect(e.message).toContain("lowercase");
      expect(e.message).not.toContain(text);
    }
  });

  it("does not fall back to another source when the named file is missing", () => {
    keyFile(join(docker, "scf-credential-key"));
    const e = refusal(() => findMasterKeys(opts({ SCF_CREDENTIAL_KEY_FILE: join(dir, "missing") })));
    expect(e.code).toBe("failed");
  });

  it("is refused on Windows without the administrator's confirmation", () => {
    const path = keyFile(join(dir, "k"));
    const e = refusal(() => findMasterKeys(opts({ SCF_CREDENTIAL_KEY_FILE: path }, "win32")));
    expect(e.message).toContain("SCF_CREDENTIAL_KEY_ACL_CHECKED=1");
    expect(findMasterKeys(opts({ SCF_CREDENTIAL_KEY_FILE: path, SCF_CREDENTIAL_KEY_ACL_CHECKED: "1" }, "win32")).current?.origin).toBe("file");
  });
});

describe("other sources", () => {
  it("finds a systemd credential (any mode) and a Docker secret", () => {
    const a = keyFile(join(systemd, "scf-credential-key"), hex(), 0o644);
    expect(findMasterKeys(opts({ CREDENTIALS_DIRECTORY: systemd })).current).toMatchObject({ origin: "systemd", path: a });
    const b = keyFile(join(docker, "scf-credential-key"), hex(), 0o444);
    expect(findMasterKeys(opts()).current).toMatchObject({ origin: "docker", path: b });
  });

  it("prefers the variable, then systemd, then Docker", () => {
    keyFile(join(docker, "scf-credential-key"));
    keyFile(join(systemd, "scf-credential-key"));
    const file = keyFile(join(dir, "k"));
    expect(findMasterKeys(opts({ CREDENTIALS_DIRECTORY: systemd })).current?.origin).toBe("systemd");
    expect(findMasterKeys(opts({ CREDENTIALS_DIRECTORY: systemd, SCF_CREDENTIAL_KEY_FILE: file })).current?.origin).toBe("file");
  });

  it("finds the old key by variable and by file name", () => {
    keyFile(join(systemd, "scf-credential-key"));
    const viaName = keyFile(join(systemd, "scf-credential-key.old"));
    expect(findMasterKeys(opts({ CREDENTIALS_DIRECTORY: systemd })).old?.path).toBe(viaName);
    const named = keyFile(join(dir, "old"));
    expect(findMasterKeys(opts({ CREDENTIALS_DIRECTORY: systemd, SCF_CREDENTIAL_OLD_KEY_FILE: named })).old?.path).toBe(named);
  });

  it("reports an old key that cannot be used, without failing the current one", () => {
    keyFile(join(docker, "scf-credential-key"));
    const bad = keyFile(join(dir, "old"), hex(), 0o666);
    const r = findMasterKeys(opts({ SCF_CREDENTIAL_OLD_KEY_FILE: bad }));
    expect(r.current?.origin).toBe("docker");
    expect(r.old).toBeUndefined();
    expect(r.oldProblem).toContain("old credential key file");
  });

  it("has no key without a source, and says how to give one", () => {
    expect(findMasterKeys(opts()).current).toBeUndefined();
    const e = refusal(() => requireMasterKey(opts()));
    expect(e.code).toBe("no-key");
    expect(e.message).toBe(NO_KEY_HELP);
    for (const word of ["SCF_CREDENTIAL_KEY_FILE", "systemd", "Docker"]) expect(e.message).toContain(word);
  });
});
