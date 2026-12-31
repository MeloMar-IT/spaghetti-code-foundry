import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";

// The wiring of #2137 in the engine's own shell-step path, with a mocked shipped-flow check and a mocked stored token.
const TOKEN = "placeholder-token-value";
vi.mock("../src/engine/guards.js", async (original) => ({ ...(await original<typeof import("../src/engine/guards.js")>()), isShippedFlow: () => true }));
vi.mock("../src/auth/ai-token.js", async (original) => ({
  ...(await original<typeof import("../src/auth/ai-token.js")>()),
  addAiToken: (env: Record<string, string | undefined>) => void (env.CLAUDE_CODE_OAUTH_TOKEN = "placeholder-token-value"),
}));

describe("a skill-write run", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "scf-measure-engine-"));
    mkdirSync(join(tmp, "runs"));
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("gives the token to screen only, not to the step after it, and masks it", async () => {
    const step = (id: string) => `  - id: ${id}\n    type: shell\n    run: 'if [ -n "$CLAUDE_CODE_OAUTH_TOKEN" ]; then echo "token: yes $CLAUDE_CODE_OAUTH_TOKEN"; else echo "token: no"; fi'`;
    const flow = parseFlow(["name: skill-write", "workspace: empty", "steps:", step("screen"), step("after")].join("\n"));
    const s = await runFlow(flow, { task: "t", repo: tmp, runsDir: join(tmp, "runs"), vars: {}, config: ConfigSchema.parse({ protected_branches: [] }) });
    expect(s.status).toBe("succeeded");
    const out = Object.fromEntries(s.history.map((h) => [h.id, h.output ?? ""]));
    expect(out.screen).toContain("token: yes");
    expect(out.after).toContain("token: no");
    expect(JSON.stringify(s.history)).not.toContain(TOKEN);
  });
});
