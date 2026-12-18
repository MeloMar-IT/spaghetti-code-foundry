import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { containersCommand } from "../src/containers/command.js";
import { imagesCommand } from "../src/containers/images.js";
import { IMAGE_NOT_ON_BASE_ERROR, notAllowedText, notOnBaseText } from "../src/containers/repo-run-image.js";
import { imageMissingText, toolMissingText, versionMismatchText } from "../src/containers/run-image.js";
import { OWN_IMAGE_IN_RUN_CONTAINER, RUN_CONTAINER_HINT } from "../src/containers/run-steps.js";
import { describeSettings, settingKeys } from "../src/settings/describe.js";
import { formatDefault } from "../src/settings/reference.js";

const root = join(__dirname, "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");
const page = read("website/content/how-to/docker.md");
const cli = read("src/cli.ts");

const MARK = "QQMARKQQ";
/** The fixed parts of a message that has variable parts: the text between the placeholders. */
const fixedParts = (text: string): string[] => text.split(MARK).map((p) => p.trim()).filter((p) => p !== "");

/** What the command prints in a container (Compose). */
async function printed(run: (out: (s: string) => void) => Promise<number>): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await run((s) => lines.push(s));
  return { code, lines };
}

/** The `scf …` command forms the page names: in code spans and in lines of code blocks, up to the first option or placeholder. */
function commandsOf(text: string): string[] {
  const spans = [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1] ?? "");
  const fenced = text.split("\n").map((l) => l.trim());
  const forms: string[] = [];
  for (const raw of [...spans, ...fenced]) {
    const at = raw.startsWith("scf ") ? 0 : raw.indexOf("exec scf scf ") >= 0 ? raw.indexOf("exec scf scf ") + "exec scf ".length : -1;
    if (at < 0) continue;
    const words: string[] = [];
    for (const w of raw.slice(at).split(/\s+/).slice(1)) {
      if (!/^[a-z][a-z-]*$/.test(w)) break;
      words.push(w);
    }
    forms.push(["scf", ...words].join(" "));
  }
  return forms;
}

const usageLines = cli.split("\n").map((l) => l.trim().replaceAll("\\`", "`"));

describe("the Docker how-to page", () => {
  it("is a how-to page in Configure and extend", () => {
    expect(page).toMatch(/^slug: docker$/m);
    expect(page).toMatch(/^group: "Configure and extend"$/m);
  });

  it("names the run container settings with the labels and defaults of the code", () => {
    const rows = page.split("\n").filter((l) => l.startsWith("| `containers."));
    const described = describeSettings().filter((d) => d.key.startsWith("containers."));
    expect(described.length).toBe(8);
    const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
    expect(rows.map((r) => (r.split("|")[1] ?? "").trim().replaceAll("`", "")).sort(byName)).toEqual(described.map((d) => d.key).sort(byName));
    for (const d of described) {
      const row = rows.find((r) => r.startsWith(`| \`${d.key}\` |`)) ?? "";
      const cells = row.split("|").map((c) => c.trim());
      expect(cells[2], d.key).toBe(`**${d.label}**`);
      expect(cells[3], d.key).toBe(formatDefault(d.default));
    }
  });

  it("names only settings that exist", () => {
    const keys = new Set(settingKeys());
    const firsts = new Set([...keys].map((k) => k.split(".")[0]));
    const flowKeys = new Set(["sandbox.docker_image"]); // a flow step key, not a setting
    const named = [...page.matchAll(/`([a-z_]+(?:\.[a-z_]+)+)`/g)]
      .map((m) => m[1] ?? "")
      .filter((k) => firsts.has(k.split(".")[0]) && !flowKeys.has(k));
    expect(named).toContain("server.allowed_hosts");
    expect(named).toContain("containers.runs");
    for (const k of named) expect(keys.has(k), k).toBe(true);
  });

  it("names only scf commands that exist, in a complete form", () => {
    const forms = new Set(commandsOf(page));
    expect(forms).toContain("scf containers");
    expect(forms).toContain("scf images build");
    expect(forms).toContain("scf user create");
    for (const f of forms) expect(usageLines.some((l) => l.startsWith(f)), f).toBe(true);
    expect(commandsOf("`scf images nonsense` and `scf images build`")).toEqual(["scf images nonsense", "scf images build"]);
  });

  it("quotes the Compose refusals of the commands", async () => {
    const c = await printed((out) => containersCommand([], { out }, { env: { SCF_CONTAINER: "1" } }));
    expect(c.code).toBe(1);
    expect(c.lines).toHaveLength(1);
    expect(page).toContain(c.lines[0] ?? "missing");
    const i = await printed((out) => imagesCommand(["build"], { out }, { env: { SCF_CONTAINER: "1" } }));
    expect(i.code).toBe(1);
    expect(i.lines).toHaveLength(1);
    expect(page).toContain(i.lines[0] ?? "missing");
  });

  it("quotes the messages of the code, with the fixed parts of each", async () => {
    const root0 = await printed((out) => containersCommand([], { out }, { env: {}, platform: "linux", uid: 0 }));
    expect(page).toContain(root0.lines[0] ?? "missing");
    const templates = [
      imageMissingText(MARK),
      versionMismatchText(MARK, MARK),
      toolMissingText([MARK]),
      notAllowedText(MARK),
      notOnBaseText(MARK).replace("<version>", MARK),
    ];
    for (const t of templates) for (const part of fixedParts(t.replace(/\(QQMARKQQ\)/g, "(…)"))) expect(page, part).toContain(part.replaceAll(MARK, "…"));
    expect(page).toContain(`${IMAGE_NOT_ON_BASE_ERROR}: …`);
    expect(page).toContain(RUN_CONTAINER_HINT);
    expect(page).toContain(OWN_IMAGE_IN_RUN_CONTAINER);
  });

  it("quotes the texts of the step runner and the service", () => {
    const runner = read("tools/containers/step-runner.mjs");
    for (const t of ["the run container ran out of memory", "the run container stopped"]) {
      expect(runner, t).toContain(t);
      expect(page, t).toContain(t);
    }
    const refusal = 'a flow with workspace "…" cannot run in a run container yet (only "empty" can); turn containers.runs off to run it';
    expect(read("src/containers/run-steps.ts")).toContain(refusal.replace("…", '${mode ?? "?"}'));
    expect(page).toContain(refusal);
    expect(read("src/containers/service.ts")).toContain("Cannot list the containers:");
    expect(read("src/containers/command.ts")).toContain("The container service did not start:");
    expect(page).toContain("The container service did not start: Cannot list the containers: …");
    expect(read("src/containers/command.ts")).toContain("The container service is listening on");
    expect(page).toContain("The container service is listening on …");
  });

  it("describes the Compose setup of compose.yaml, with the files it needs", () => {
    const compose = read("compose.yaml");
    for (const t of ["scf:", "SCF_IMAGE_TAG", "SCF_TRUST_GATEWAY", '"127.0.0.1:${SCF_PORT:-4777}:4777"', "scf-credential-key"]) {
      expect(compose, t).toContain(t);
      expect(page, t).toContain(t.replace(/^scf:$/, "docker compose up -d"));
    }
    // the build context and the Dockerfile: the page tells the reader to keep the release folder
    expect(compose).toContain("context: images/local");
    expect(compose).toContain("dockerfile: server.Dockerfile");
    expect(page).toContain("images/local/server.Dockerfile");
    expect(page).toContain("git clone --branch v<version>");
    expect(read("docs/USER_GUIDE.md")).toContain("`compose.yaml` alone is not enough");
  });

  it("says one container per run, shared by its steps (the runner starts it once)", () => {
    expect(page).toContain("Each run gets its own container, shared by all its steps.");
    expect(page).not.toMatch(/container of its own|each step of each change|every step of a change runs in/i);
    expect(read("website/content/how-to/safety.md")).not.toMatch(/every step of a change in its own container/);
    expect(read("src/engine/runner.ts")).toContain("box = await startRunContainer({");
  });

  it("does not describe what is not built", () => {
    expect(page).not.toMatch(/systemd|linux server/i);
  });

  it("leaves the user guide and the help text up to date", () => {
    expect(read("docs/USER_GUIDE.md")).not.toContain("so until then use Codex steps");
    expect(cli).not.toContain("nothing uses it yet");
  });
});
