// Run only by tests/temp-check.test.ts. TEMP_CASE: "pass" or "fail". It checks where the helper folders are and fills some.
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { expect, it } from "vitest";

it(`runs the ${process.env.TEMP_CASE} case`, () => {
  const dirs = [process.env.FACTORY_HOME, process.env.CODEX_HOME, process.env.SCF_WATCH_HOME, process.env.SCF_DOCKER_SECRETS_DIR, dirname(process.env.SCF_SECURITY_BIN ?? "")];
  const parents = new Set(dirs.map((d) => realpathSync(dirname(d ?? "/nonexistent"))));
  expect(parents.size).toBe(1);
  const [parent] = [...parents];
  expect(basename(parent!)).toMatch(/^scf-t-/);
  expect(dirname(parent!)).toBe(realpathSync(tmpdir()));
  writeFileSync(join(process.env.FACTORY_HOME!, "data.txt"), "x");
  mkdirSync(join(process.env.CODEX_HOME!, "nested"));
  writeFileSync(join(process.env.CODEX_HOME!, "nested", "f.txt"), "x");
  if (process.env.TEMP_CASE === "fail") expect(1).toBe(2);
});
