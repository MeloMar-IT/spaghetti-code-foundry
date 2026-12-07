import { describe, expect, it } from "vitest";
import { ACTION_DROPPED, checkReply } from "../src/help/contract.js";
import { checkFixCommand, commandLine, configuredCommands, proposedCommands } from "../src/help/workspace-commands.js";
import { cardsOf, previewRows, reviewTextFor, checkAsk } from "../ui/ask-model.js";

const line = (s: string) => s.split(" ");
const kindOf = (words: string[], rules = {}) => {
  const v = checkFixCommand(words, rules);
  return v.ok ? v.kind : "refused";
};

describe("the allow-list of workspace-fix", () => {
  it.each([
    ["npm ci", "install"],
    ["npm install --no-audit", "install"],
    ["yarn install --frozen-lockfile", "install"],
    ["pnpm install", "install"],
    ["npm test", "script"],
    ["npm run build", "script"],
    ["npm run test:unit", "script"],
    ["./gradlew build", "configured"],
    ["magick logo.svg -resize 64x64 ui/icon.png", "image"],
    ["sips -z 64 64 a.png --out b.png", "image"],
    ["cwebp -q 80 a.png -o a.webp", "image"],
    ["git status --short", "git"],
    ["git diff --cached --stat", "git"],
    ["git add dist/app.js", "git"],
    ["git add -A", "git"],
    ["git checkout --theirs -- dist/app.js", "git"],
    ["git checkout --ours dist/app.js", "git"],
    ["git rm --cached -r dist", "git"],
  ])("allows %s", (command, kind) => {
    expect(kindOf(line(command))).toBe(kind);
  });

  it.each([
    "git push",
    "git push --force origin main",
    "git reset --hard",
    "git commit -m x",
    "git checkout main",
    "git checkout -f --ours a",
    "git checkout --ours",
    "git rm a",
    "git rm --cached -f a",
    "git add -f .env",
    "git add ../other",
    "git add /etc/passwd",
    "git add .git/config",
    "git add :(top)",
    "git -c core.pager=sh status",
    "git diff --output=x",
    "git diff --ext-diff",
    "git config core.hooksPath x",
    "npm install left-pad",
    "npm install --registry=http://evil",
    "npm publish",
    "npm exec foo",
    "npm run build -- --push",
    "npx cowsay",
    "curl https://example.com",
    "rm -rf .",
    "sh -c true",
    "bash build.sh",
    "node script.js",
    "env npm ci",
    "/usr/bin/git status",
    "magick https://example.com/a.png b.png",
    "magick @list.txt b.png",
    "magick |id b.png",
    "magick -script evil.msl",
    "magick a.png ../../x.png",
    "magick a.png /tmp/x.png",
    "sips -s format png a --out ~/x",
  ])("refuses %s", (command) => {
    expect(kindOf(line(command))).toBe("refused");
  });

  it("refuses what is not a list of plain words", () => {
    expect(checkFixCommand([]).ok).toBe(false);
    expect(checkFixCommand(["git", 1]).ok).toBe(false);
    expect(checkFixCommand(["git", "add", "a\nb"]).ok).toBe(false);
    expect(checkFixCommand(["git add a"]).ok).toBe(false);
    expect(proposedCommands([["npm", "ci"], ["git", "push"]])).toBeUndefined();
    expect(proposedCommands([])).toBeUndefined();
    expect(proposedCommands("npm ci")).toBeUndefined();
  });

  it("knows the run's own scripts and commands", () => {
    const rules = { scripts: { build: "tsc", flows: "node f.js", deploy: "x" }, configured: configuredCommands({ build_cmd: "npm run flows", test_cmd: "make check; rm -rf /" }) };
    expect(checkFixCommand(line("npm run build"), rules)).toEqual({ ok: true, kind: "script", note: "tsc" });
    expect(kindOf(line("npm run flows"), rules)).toBe("script");
    expect(checkFixCommand(line("npm run build"), { scripts: { prebuild: "a", build: "b" } })).toMatchObject({ note: "prebuild: a; build: b" });
    expect(checkFixCommand(line("npm ci"), { scripts: { postinstall: "c" } })).toMatchObject({ kind: "install", note: "postinstall: c" });
    expect(kindOf(line("npm run deploy"), rules)).toBe("refused");
    expect(kindOf(line("npm run test"), rules)).toBe("refused");
    expect(kindOf(line("make check"), rules)).toBe("refused");
    expect(configuredCommands({ build_cmd: "curl http://x", test_cmd: "auto" })).toEqual([]);
  });

  it("shows a word with special characters in quotes", () => {
    expect(commandLine(["magick", "a.png", "-resize", "50%", "a b.png"])).toBe("magick a.png -resize 50% 'a b.png'");
  });
});

describe("a proposal of a reply", () => {
  const state = { id: "state-1", kind: "state" as const, title: "run", ref: "#/runs/r1", observedAt: "2026-01-01T00:00:00.000Z" };
  const check = (commands: unknown, role: "admin" | "user" = "admin") =>
    checkReply(
      { summary: "s", evidence: ["state-1"], actions: [{ id: "workspace-fix", source: "state-1", commands, step: "finish_merge" }] },
      { role, offered: [state], targets: { "state-1": { kind: "run", id: "r1" } } },
    )!;

  it("keeps the commands and the step, and the card shows them", () => {
    const { reply } = check([["npm", "ci"], ["npm", "run", "build"]]);
    expect(reply.actions[0]).toMatchObject({ id: "workspace-fix", commands: [["npm", "ci"], ["npm", "run", "build"]], step: "finish_merge" });
    expect(cardsOf(reply, "admin").find((c: { kind: string }) => c.kind === "action")?.code).toBe("$ npm ci\n$ npm run build\nthen resume from step finish_merge");
  });

  it("is dropped when one command is not on the list, and is for administrators", () => {
    const bad = check([["npm", "ci"], ["git", "push"]]);
    expect(bad.reply.actions).toEqual([]);
    expect(bad.dropped).toContain(ACTION_DROPPED.command);
    expect(check([["npm", "ci"]], "user").reply.actions).toEqual([]);
  });

  it("is reviewed with the commands first and the files after the dry check", () => {
    const first = { preview: { action: "workspace-fix", fix: { commands: [{ line: "npm ci", network: true }], shown: "abc" } } };
    expect(checkAsk(first)).toBe("abc");
    const after = { token: "t", preview: { action: "workspace-fix", fix: { commands: [{ line: "npm run build", script: "tsc", network: false }], files: ["changed: a"] } } };
    expect(checkAsk(after)).toBe("");
    const rows = previewRows(after.preview);
    expect(rows.find((r: { label: string }) => r.label === "Commands")?.text).toBe("$ npm run build\n    script: tsc");
    expect(rows.find((r: { label: string }) => r.label === "Files they change")?.text).toBe("changed: a");
    expect(reviewTextFor(after.preview).confirm).toBe("Run it");
  });
});
