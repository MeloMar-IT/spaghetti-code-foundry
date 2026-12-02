// The logic of the fake `security` tool, used by fake-security.mjs (a process) and by the in-process fake of the tests.
// FAKE_KEYCHAIN_FILE: where the items live. FAKE_KEYCHAIN_LOG: one JSON line per call (arguments only).
// FAKE_KEYCHAIN_FAIL: "find", "add", "delete" or "dump" makes that call fail.
// FAKE_KEYCHAIN_FAIL_ONCE: the first call of that kind fails, later ones work (a marker file next to the items remembers it).
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const OPS = { "find-generic-password": "find", "add-generic-password": "add", "delete-generic-password": "delete", "dump-keychain": "dump" };

const result = (status, stdout = "", stderr = "") => ({ status, stdout, stderr });

/** One call of the tool. `input` is what the tool would read from stdin. The environment is read on every call. */
export function fakeSecurity(args, input, env = process.env) {
  const file = env.FAKE_KEYCHAIN_FILE;
  if (env.FAKE_KEYCHAIN_LOG) appendFileSync(env.FAKE_KEYCHAIN_LOG, JSON.stringify(args) + "\n");
  const items = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});
  const arg = (flag) => args[args.indexOf(flag) + 1];
  const name = `${arg("-s")}\u0000${arg("-a")}`;
  const op = OPS[args[0]];
  if (!op) return result(2);
  const once = env.FAKE_KEYCHAIN_FAIL_ONCE === op && !existsSync(`${file}.once`);
  if (once) writeFileSync(`${file}.once`, "");
  if (once || env.FAKE_KEYCHAIN_FAIL === op) return result(1, "", "security: fake failure\n");
  // like `security dump-keychain` without -d: the attributes of every item, never a value
  if (op === "dump") {
    const dump = Object.keys(items()).map((key) => {
      const [service, account] = key.split("\u0000");
      return `keychain: "${args[1]}"\nversion: 512\nclass: "genp"\nattributes:\n    "acct"<blob>="${account}"\n    "svce"<blob>="${service}"\n`;
    });
    return result(0, dump.join(""));
  }
  if (op === "find") {
    const v = items()[name];
    return v === undefined ? result(44) : result(0, v + "\n");
  }
  if (op === "delete") {
    const all = items();
    if (!(name in all)) return result(44);
    delete all[name];
    writeFileSync(file, JSON.stringify(all));
    return result(0);
  }
  // `-w` last: the password comes from stdin, twice
  if (args.at(-1) !== "-w") return result(3);
  const lines = input.split("\n");
  if (!lines[0] || lines[0] !== lines[1]) return result(4);
  const all = items();
  all[name] = lines[0];
  writeFileSync(file, JSON.stringify(all));
  return result(0);
}
