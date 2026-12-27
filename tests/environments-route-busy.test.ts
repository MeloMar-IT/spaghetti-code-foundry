// PUT /api/admin/repos/:id/environments: how the route saves the intent, the list and the preview setting (#1840, #1914).
// Unit tests: the store and the repo lookup are replaced.
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StoreError } from "../src/auth/store.js";
import { EnvironmentsAuditPending, EnvironmentsBusy } from "../src/environments/config.js";
import { environmentRoutes } from "../src/server/api-environments.js";
import { HttpError } from "../src/server/http.js";
import type { ApiContext } from "../src/server/server.js";

const mocks = vi.hoisted(() => ({ save: vi.fn(), record: vi.fn(), settle: vi.fn() }));

vi.mock("../src/auth/repos.js", async (orig) => ({
  ...(await orig<typeof import("../src/auth/repos.js")>()),
  getRepo: () => ({ id: "r1", url: "local:r1", owner: "o1", method: "local" }),
}));
vi.mock("../src/environments/config.js", async (orig) => ({ ...(await orig<typeof import("../src/environments/config.js")>()), setRepoEnvironments: mocks.save }));
vi.mock("../src/environments/preview-store.js", async (orig) => ({
  ...(await orig<typeof import("../src/environments/preview-store.js")>()),
  recordPreviewIntent: mocks.record,
  settlePreviewIntent: mocks.settle,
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
  mocks.record.mockReset();
  mocks.settle.mockReset();
  mocks.record.mockReturnValue({ op: "op-1" });
});

describe("PUT environments, a save that rejects", () => {
  const body = { environments: null, preview_environment: "staging" };

  it("answers 503 with the fixed text for a busy save and drops the intent", async () => {
    mocks.save.mockRejectedValue(new EnvironmentsBusy("secret detail that must not be shown"));
    const e = await failure(body);
    expect(e.status).toBe(503);
    expect(e.message).toBe("the environments are not saved: an earlier change is still being checked; try again in a moment");
    expect(mocks.settle).toHaveBeenCalledWith("r1", "op-1", false);
    expect(logs).toEqual(["environments: a pending audit line could not be checked"]);
  });

  it("keeps the 500 answer when the audit line is pending, and applies the intent (the list is saved)", async () => {
    mocks.save.mockRejectedValue(new EnvironmentsAuditPending("x"));
    const e = await failure(body);
    expect(e.status).toBe(500);
    expect(e.message).toContain("audit line is not written yet");
    expect(mocks.settle).toHaveBeenCalledWith("r1", "op-1", true);
  });

  it("keeps the storage-failure answer; the stored list decides about the intent", async () => {
    mocks.save.mockRejectedValue(new StoreError("unreadable", "/x/environments.json", "cannot be read"));
    const e = await failure(body);
    expect(e.status).toBe(500);
    expect(e.message).not.toContain("environments.json");
    expect(mocks.settle).toHaveBeenCalledWith("r1", "op-1", true);
  });

  it("keeps the answer of the failed save when settling fails too", async () => {
    mocks.save.mockRejectedValue(new EnvironmentsBusy("x"));
    mocks.settle.mockImplementation(() => {
      throw new Error("disk");
    });
    const e = await failure(body);
    expect(e.status).toBe(503);
  });
});

describe("PUT environments, a save that works", () => {
  it("applies the intent and answers 200", async () => {
    mocks.save.mockResolvedValue({ environments: [], changed: true });
    expect(await put({ environments: null, preview_environment: "staging" })).toBe(true);
    expect(mocks.record).toHaveBeenCalledTimes(1);
    expect(mocks.settle).toHaveBeenCalledWith("r1", "op-1", true);
  });

  it("answers 500 with a fixed text and keeps the intent when settling throws after the list is saved", async () => {
    mocks.save.mockResolvedValue({ environments: [], changed: true });
    mocks.settle.mockImplementation(() => {
      throw new Error("secret detail");
    });
    const e = await failure({ environments: null, preview_environment: "staging" });
    expect(e.status).toBe(500);
    expect(e.message).toBe("the environments are saved, but the preview environment is not set yet; it is set when the server starts again");
    expect(logs).toEqual(["environments: the preview environment is not set yet"]);
  });

  it("writes no intent when the body has no preview_environment", async () => {
    mocks.save.mockResolvedValue({ environments: [], changed: true });
    expect(await put({ environments: null })).toBe(true);
    expect(mocks.record).not.toHaveBeenCalled();
    expect(mocks.settle).not.toHaveBeenCalled();
  });

  it("runs two saves of one repository in order: the second starts after the first has settled", async () => {
    const events: string[] = [];
    let release: () => void = () => undefined;
    mocks.save.mockImplementationOnce(async () => {
      events.push("save 1");
      await new Promise<void>((r) => {
        release = r;
      });
      return { environments: [], changed: true };
    });
    mocks.save.mockImplementationOnce(async () => {
      events.push("save 2");
      return { environments: [], changed: true };
    });
    mocks.record.mockImplementation(() => {
      events.push("record");
      return { op: "op-1" };
    });
    mocks.settle.mockImplementation(() => {
      events.push("settle");
    });
    const first = put({ environments: null, preview_environment: "staging" });
    const second = put({ environments: null, preview_environment: "staging" });
    // wait until the first save is running; the second must not have recorded anything yet
    await vi.waitFor(() => expect(events).toEqual(["record", "save 1"]));
    release();
    await Promise.all([first, second]);
    expect(events).toEqual(["record", "save 1", "settle", "record", "save 2", "settle"]);
  });
});
