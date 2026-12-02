import { describe, expect, it } from "vitest";
// first: loading the guard on its own would run into imports that go round
import "../src/help/store.js";
import { allowedGitCall,gitPlace, type GitPlace } from "../src/engine/diff.js";
import { parseToolCall } from "../src/help/tools.js";
import { changesPage, checkWorkspacePath, cutAtLines, hunkSides, isInside, isSecretName, keepsLines, patchSections, selectLines, unquoteGitPath } from "../src/help/workspace-paths.js";

describe("a path of a workspace", () => {
  it("is refused when it is not a plain relative path", () => {
    const bad = ["", "/etc/passwd", "../x", "a/../b", "a/../../x", "a//b", "./a", "a/", "C:x", "a\\b", "a\nb", "a".repeat(501)];
    for (const p of bad) expect(checkWorkspacePath(p), JSON.stringify(p)).toEqual({ ok: false, why: "bad" });
  });

  it("is refused by name when the file may hold a secret, whatever the case", () => {
    const secret = [".env", ".env.local", ".ENV", ".ENV.local", "deep/.env.prod", ".env.d/x/.envrc", "k/server.pem", "k/server.PEM", "tls.key", "id_rsa", "id_ed25519", "id_ed25519.pub", ".git/config", "sub/.git/HEAD", ".GIT/x"];
    for (const p of secret) expect(checkWorkspacePath(p), p).toEqual({ ok: false, why: "secret" });
  });

  it("is allowed otherwise", () => {
    for (const p of ["src/env.ts", "docs/keys.md", ".github/x.yml", "my.env.example.md", "src/id/a.ts", "a b/ü.txt"]) {
      expect(checkWorkspacePath(p), p).toEqual({ ok: true });
      expect(isSecretName(p), p).toBe(false);
    }
  });

  it("is inside a folder only when it is the folder or under it", () => {
    expect(isInside("/w/run", "/w/run")).toBe(true);
    expect(isInside("/w/run", "/w/run/a/b")).toBe(true);
    expect(isInside("/w/run", "/w/run-2/a")).toBe(false);
    expect(isInside("/w/run", "/w")).toBe(false);
    expect(isInside("/", "/a")).toBe(true);
  });

  it("links to the changes of a run", () => {
    expect(changesPage("r-1")).toBe("#/runs/r-1/changes");
  });
});

const section = (...lines: string[]) => `${lines.join("\n")}\n`;
const names = (patch: string) => patchSections(patch).map(({ oldPath, newPath, known }) => ({ oldPath, newPath, known }));
const both = (p: string) => ({ oldPath: p, newPath: p, known: true });

describe("a patch of git", () => {
  it("reads a quoted name with its escapes and its UTF-8 bytes", () => {
    expect(unquoteGitPath("plain name.txt")).toBe("plain name.txt");
    expect(unquoteGitPath('"a\\"b\\\\c\\td\\ne.txt"')).toBe('a"b\\c\td\ne.txt');
    expect(unquoteGitPath('"gr\\303\\274n.txt"')).toBe("grün.txt");
    for (const bad of ['"open', '"a\\qb"', '"a"b"', '"\\303x"', '"']) expect(unquoteGitPath(bad), bad).toBeUndefined();
  });

  it("names changed, added and deleted files, also with spaces", () => {
    const patch =
      section("diff --git a/a b.txt b/a b.txt", "index 1..2 100644", "--- a/a b.txt\t", "+++ b/a b.txt\t", "@@ -1 +1 @@", "-one", "+two") +
      section("diff --git a/new.txt b/new.txt", "new file mode 100644", "index 0..1", "--- /dev/null", "+++ b/new.txt", "@@ -0,0 +1 @@", "+x") +
      section("diff --git a/old.txt b/old.txt", "deleted file mode 100644", "index 1..0", "--- a/old.txt", "+++ /dev/null", "@@ -1 +0,0 @@", "-x");
    expect(names(patch)).toEqual([both("a b.txt"), { oldPath: undefined, newPath: "new.txt", known: true }, { oldPath: "old.txt", newPath: undefined, known: true }]);
    expect(patchSections(patch).map((s) => s.text).join("")).toBe(patch);
  });

  it("names quoted files, and renames and copies without content changes", () => {
    const patch =
      section('diff --git "a/gr\\303\\274n.txt" "b/gr\\303\\274n.txt"', "index 1..2 100644", '--- "a/gr\\303\\274n.txt"', '+++ "b/gr\\303\\274n.txt"', "@@ -1 +1 @@", "-a", "+b") +
      section("diff --git a/from.txt b/to.txt", "similarity index 100%", "rename from from.txt", "rename to to.txt") +
      section('diff --git a/x "b/q\\"uote"', "similarity index 100%", "copy from x", 'copy to "q\\"uote"') +
      section('diff --git "a/t\\tab" "b/t\\tab"', "old mode 100644", "new mode 100755") +
      section("diff --git a/pic.bin b/pic.bin", "new file mode 100644", "index 0..1", "Binary files /dev/null and b/pic.bin differ") +
      section("diff --git a/gone empty b/gone empty", "deleted file mode 100644", "index 1..0");
    expect(names(patch)).toEqual([both("grün.txt"), { oldPath: "from.txt", newPath: "to.txt", known: true }, { oldPath: "x", newPath: 'q"uote', known: true }, both("t\tab"), { oldPath: undefined, newPath: "pic.bin", known: true }, { oldPath: "gone empty", newPath: undefined, known: true }]);
  });

  it("takes no name from a line of the content", () => {
    const patch = section("diff --git a/real b/real", "index 1..2 100644", "--- a/real", "+++ b/real", "@@ -1,2 +1,2 @@", "--- a/.env", "+++ b/x", "-rename from y");
    expect(names(patch)).toEqual([both("real")]);
  });

  it("does not guess a name it cannot read", () => {
    const unknown = { oldPath: undefined, newPath: undefined, known: false };
    expect(names(section("diff --git a/one b/two", "old mode 100644", "new mode 100755"))).toEqual([unknown]);
    expect(names(section("diff --git a/x b/x", '--- "a/\\q"', "+++ b/x", "@@ -1 +1 @@"))).toEqual([unknown]);
    expect(names(section("diff --git a/x b/y", "rename from x"))).toEqual([unknown]);
    expect(names("something else\n")).toEqual([unknown]);
    expect(patchSections("")).toEqual([]);
  });

  it("shows both names of a rename from or to a secret file", () => {
    const patch = section("diff --git a/.env b/plain", "similarity index 100%", "rename from .env", "rename to plain") + section("diff --git a/plain b/x.key", "similarity index 100%", "rename from plain", "rename to x.key");
    for (const s of patchSections(patch)) expect([s.oldPath!, s.newPath!].some(isSecretName)).toBe(true);
  });

  it("gives the old and the new side of every hunk without the prefixes", () => {
    const text = section("diff --git a/f b/f", "--- a/f", "+++ b/f", "@@ -1,3 +1,3 @@", " BEGIN", "-old", "+new", " END", "@@ -9 +9 @@", "-a", "+b", "\\ No newline at end of file");
    expect(hunkSides(text)).toEqual(["BEGIN\nold\nEND", "BEGIN\nnew\nEND", "a", "b"]);
    expect(hunkSides("diff --git a/f b/f\n")).toEqual([]);
  });
});

describe("cutting guarded text", () => {
  it("sees a removal that joined lines", () => {
    expect(keepsLines("a\ntoken\nb", "a\n[removed]\nb")).toBe(true);
    expect(keepsLines("a\nBEGIN\nEND\nb", "a\n[removed]\nb")).toBe(false);
  });

  it("cuts at the end of a line", () => {
    expect(cutAtLines("abc\ndef", 20)).toEqual({ text: "abc\ndef", cut: false });
    expect(cutAtLines("abc\ndef\nghi", 9)).toEqual({ text: "abc\ndef", cut: true });
    expect(cutAtLines("abcdefgh", 3)).toEqual({ text: "abc", cut: true });
  });

  it("picks numbered lines, whole ones only", () => {
    const text = "one\r\ntwo\nthree\n";
    expect(selectLines(text, 1, 200, 100)).toEqual({ text: "1| one\n2| two\n3| three", from: 1, to: 3, total: 3 });
    expect(selectLines(text, 2, 2, 100)).toEqual({ text: "2| two", from: 2, to: 2, total: 3 });
    expect(selectLines(text, 1, 3, 15)).toEqual({ text: "1| one\n2| two", from: 1, to: 2, total: 3 });
    expect(selectLines(text, 9, 12, 100)).toEqual({ text: "", total: 3 });
    expect(selectLines(text, 3, 3, 4)).toEqual({ text: "", total: 3 });
  });
});

describe("the git calls that are allowed", () => {
  const allowed: Record<GitPlace, string[]> = { workspace: ["rev-parse", "merge-base"], setup: ["init"], private: ["read-tree", "add", "diff", "ls-files", "log"] };

  it("are these and no others", () => {
    const all = [...Object.values(allowed).flat(), "status", "commit", "checkout", "config", "fetch", "push", "cat-file", "-c", "--git-dir=x"];
    for (const [where, list] of Object.entries(allowed)) {
      for (const sub of all) expect(allowedGitCall(where as GitPlace, [sub, "x"]), `${where} ${sub}`).toBe(list.includes(sub));
      expect(allowedGitCall(where as GitPlace, [])).toBe(false);
    }
  });

  it("count as private only with a GIT_DIR of the server", () => {
    expect(gitPlace(["diff"], { GIT_DIR: "/tmp/p" })).toBe("private");
    expect(gitPlace(["init"])).toBe("setup");
    expect(gitPlace(["diff"], { GIT_WORK_TREE: "/w" })).toBe("workspace");
  });
});

describe("a request for a look-up in a workspace", () => {
  const code = (tool: string, args: unknown) => {
    const r = parseToolCall({ tool, args });
    return r.kind === "refused" ? r.code : r.kind;
  };

  it("takes good arguments", () => {
    const good: [string, Record<string, unknown>][] = [
      ["workspace_status", { id: "r1" }],
      ["workspace_diff", { id: "r1" }],
      ["workspace_diff", { id: "r1", path: "src/a b.ts" }],
      ["workspace_log", { id: "r1", n: 20 }],
      ["read_file", { id: "r1", path: "src/app.ts" }],
      ["read_file", { id: "r1", path: ".env", from: 10, to: 209 }],
      ["read_file", { id: "r1", path: "a", to: 200 }],
    ];
    for (const [tool, args] of good) expect(parseToolCall({ tool, args }), JSON.stringify(args)).toEqual({ kind: "tool", call: { tool, args } });
  });

  it("refuses the rest", () => {
    const bad: [string, unknown][] = [
      ["workspace_status", {}],
      ["workspace_status", { id: "../x" }],
      ["workspace_status", { id: "r1", path: "a" }],
      ["workspace_diff", { id: "r1", path: "/etc/passwd" }],
      ["workspace_diff", { id: "r1", path: "../x" }],
      ["workspace_log", { id: "r1", n: 0 }],
      ["workspace_log", { id: "r1", n: 21 }],
      ["workspace_log", { id: "r1", n: "3" }],
      ["read_file", { id: "r1" }],
      ["read_file", { id: "r1", path: "a/../../x" }],
      ["read_file", { id: "r1", path: "a", from: 0 }],
      ["read_file", { id: "r1", path: "a", from: 5, to: 4 }],
      ["read_file", { id: "r1", path: "a", from: 1, to: 201 }],
      ["read_file", { id: "r1", path: "a", to: 201 }],
      ["read_file", { id: "r1", path: "a", extra: 1 }],
      ["read_file", { id: "r1", path: `x/ghp_${"a".repeat(36)}` }],
    ];
    for (const [tool, args] of bad) expect(code(tool, args), `${tool} ${JSON.stringify(args)}`).toBe("bad-arguments");
  });
});
