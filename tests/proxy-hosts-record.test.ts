// The saved list of a run's proxy (#1743): a plain file in the run's container folder. Unit tests on a temporary folder.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readProxyHosts, writeProxyHosts } from "../src/containers/proxy-hosts.js";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "proxy-hosts-"));
  mkdirSync(join(dir, "container"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the saved list of a proxy", () => {
  it("reads back what was written", () => {
    writeProxyHosts(dir, ["github.com", "jira.example.invalid:8443"]);
    expect(readProxyHosts(dir)).toEqual(["github.com", "jira.example.invalid:8443"]);
  });

  it("has no record when no file was written, and reads a broken file as invalid", () => {
    expect(readProxyHosts(dir)).toBeUndefined();
    writeFileSync(join(dir, "container", "proxy-hosts.json"), "{");
    expect(readProxyHosts(dir)).toBe("invalid");
    writeFileSync(join(dir, "container", "proxy-hosts.json"), JSON.stringify({ hosts: [1] }));
    expect(readProxyHosts(dir)).toBe("invalid");
    writeFileSync(join(dir, "container", "proxy-hosts.json"), JSON.stringify([]));
    expect(readProxyHosts(dir)).toBe("invalid");
  });

  it("throws when the folder cannot be written, so the caller refuses the start", () => {
    expect(() => writeProxyHosts(join(dir, "missing", "run"), ["a.example.invalid"])).not.toThrow(); // made when missing
    const file = join(dir, "container", "blocked");
    writeFileSync(file, "a file where a folder should be");
    expect(() => writeProxyHosts(file, ["a.example.invalid"])).toThrow();
  });
});
