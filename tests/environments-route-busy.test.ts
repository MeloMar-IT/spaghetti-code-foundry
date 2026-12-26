// PUT /api/admin/repos/:id/environments: how the route answers when the save rejects (#1840). Unit tests: the store and the repo lookup are replaced.
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StoreError } from "../src/auth/store.js";
import { EnvironmentsAuditPending, EnvironmentsBusy } from "../src/environments/config.js";
import { environmentRoutes } from "../src/server/api-environments.js";
import { HttpError } from "../src/server/http.js";
import type { ApiContext } from "../src/server/server.js";

const mocks = vi.hoisted(() => ({ save: vi.fn(), setPreview: vi.fn() }));

vi.mock("../src/auth/repos.js", async (orig) => ({
  ...(await orig<typeof import("../src/auth/repos.js")>()),
  getRepo: () => ({ id: "r1", url: "local:r1", owner: "o1", method: "local" }),
}));
vi.mock("../src/environments/config.js", async (orig) => ({ ...(await orig<typeof import("../src/environments/config.js")>()), setRepoEnvironments: mocks.save }));
vi.mock("../src/environments/preview-store.js", async (orig) => ({
  ...(await orig<typeof import("../src/environments/preview-store.js")>()),
  setPreviewEnvironment: mocks.setPreview,
  checkPreviewEnvironment: () => null,
  previewEnvironmentOf: () => undefined,
}));

const logs: string[] = [];
const ctx = { diagLog: (m: string) => logs.push(m) } as unknown as ApiContext;
const req = (body: unknown): IncomingMessage =>
  Object.assign(
    (async function* () {
      yield Buffer.from(JSON.stringify(body));
    })(),
    { headers: { "content-type": "application/json" }, url: "/" },
  ) as unknown as IncomingMessage;
const res = { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse;
const put = (body: unknown) => environmentRoutes(ctx, req(body), res, ["admin", "repos", "r1", "environments"], "PUT", { id: "admin1", role: "admin" } as never);
const failure = async (body: unknown): Promise<HttpError> => {
  try {
    await put(body);
  } catch (e) {
    expect(e).toBeInstanceOf(HttpError);
    return e as HttpError;
  }
  throw new Error("the route did not fail");
};

beforeEach(() => {
  logs.length = 0;
  mocks.save.mockReset();
  mocks.setPreview.mockReset();
});

describe("PUT environments, a save that rejects", () => {
  const body = { environments: null, preview_environment: "staging" };

  it("answers 503 with the fixed text for a busy save and skips the preview setting", async () => {
    mocks.save.mockRejectedValue(new EnvironmentsBusy("secret detail that must not be shown"));
    const e = await failure(body);
    expect(e.status).toBe(503);
    expect(e.message).toBe("the environments are not saved: an earlier change is still being checked; try again in a moment");
    expect(mocks.setPreview).not.toHaveBeenCalled();
    expect(logs).toEqual(["environments: a pending audit line could not be checked"]);
  });

  it("keeps the 500 answer when the audit line is pending", async () => {
    mocks.save.mockRejectedValue(new EnvironmentsAuditPending("x"));
    const e = await failure(body);
    expect(e.status).toBe(500);
    expect(e.message).toContain("audit line is not written yet");
    expect(mocks.setPreview).not.toHaveBeenCalled();
  });

  it("keeps the storage-failure answer", async () => {
    mocks.save.mockRejectedValue(new StoreError("unreadable", "/x/environments.json", "cannot be read"));
    const e = await failure(body);
    expect(e.status).toBe(500);
    expect(e.message).not.toContain("environments.json");
    expect(mocks.setPreview).not.toHaveBeenCalled();
  });
});
