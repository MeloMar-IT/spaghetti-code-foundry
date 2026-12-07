import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addRepo, setRepoSettings } from "../src/auth/repos.js";
import type { User } from "../src/auth/users.js";
import { ciWatchFile, writeCi } from "../src/ci-watch.js";
import { ciFor } from "../src/server/api-github-watch.js";
import type { ApiContext } from "../src/server/server.js";

let tmp: string;
let saved: string | undefined;
let ctx: ApiContext;
let repoId: string;
const user = (id: string, role = "user") => ({ id, role }) as User;
const owner = "11111111-1111-4111-8111-111111111111";

beforeAll(() => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "api-ci-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  mkdirSync(process.env.FACTORY_HOME);
  ctx = { opts: { runsDir: join(tmp, "runs") } } as ApiContext;
  repoId = addRepo(owner, { url: "https://github.com/Acme/App.git" }, { ownerOk: () => true }).id;
  writeCi(ciWatchFile(ctx.opts.runsDir), "acme/app", { repo: "acme/app", main: "main", checkedAt: "2026-01-01T00:00:00Z", readAt: "2026-01-01T00:00:00Z", workflows: {} });
});
afterAll(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

describe("GET repos/:id/ci", () => {
  it("answers the owner and an admin from the stored state", () => {
    const view = { watched: true, readAt: "2026-01-01T00:00:00Z", branches: [{ branch: "main", red: [] }] };
    expect(ciFor(ctx, user(owner), repoId)).toMatchObject(view);
    expect(ciFor(ctx, user("other", "admin"), repoId)).toMatchObject(view);
  });

  it("answers the bot pull requests, without the internal fields", () => {
    expect(ciFor(ctx, user(owner), repoId).botPrs).toEqual({ setting: "ask", open: 0, closed: [] });
    const at = "2026-01-01T00:00:00Z";
    const entry = { number: 3, title: "Bump", at };
    writeCi(ciWatchFile(ctx.opts.runsDir), "acme/app", { repo: "acme/app", main: "main", checkedAt: at, readAt: at, workflows: {}, botPrs: { setting: "close", checkedAt: at, readAt: at, open: 1, titles: ["t"], closed: [entry], pending: [entry] } });
    setRepoSettings(repoId, { bot_prs: "close" });
    expect(ciFor(ctx, user(owner), repoId).botPrs).toEqual({ setting: "close", open: 1, closed: [entry], readAt: at });
  });

  it("answers 404 to another user and for an unknown id", () => {
    expect(() => ciFor(ctx, user("other"), repoId)).toThrow("no such repository");
    expect(() => ciFor(ctx, user(owner), "00000000-0000-4000-8000-000000000000")).toThrow("no such repository");
  });
});
