// The preview environment field of the Environments editor (#1791). The module is plain JavaScript; the API is replaced. Unit tests.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type FakeElement, installFakeDom } from "./helpers/fake-dom.js";

const api = {
  repoEnvironments: vi.fn(),
  repoDeploys: vi.fn(),
  setRepoEnvironments: vi.fn(),
};
vi.mock("../ui/api.js", () => ({ api }));

interface Module {
  environmentsPart: (id: string, o?: { admin?: boolean }) => { el: FakeElement };
}
let restore: () => void;
let mod: Module;
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r));
};

beforeAll(async () => {
  restore = installFakeDom();
  mod = (await import("../ui/environments.js" as string)) as Module;
});
afterAll(() => restore());
beforeEach(() => {
  api.repoEnvironments.mockReset().mockResolvedValue({ environments: [], list: [], preview_environment: "preview" });
  api.repoDeploys.mockReset().mockResolvedValue({ deploys: [] });
  api.setRepoEnvironments.mockReset().mockResolvedValue({});
});

describe("the preview environment field", () => {
  it("has a label, is filled from the answer, and Save sends it with the list", async () => {
    const { el } = mod.environmentsPart("r1", { admin: true });
    await flush();
    const input = el.all("input").find((i) => i.attrs.id === "preview-env-r1")!;
    expect(el.all("label").some((l) => l.attrs.for === "preview-env-r1" && l.textContent.startsWith("Preview environment"))).toBe(true);
    expect(input.value).toBe("preview");
    input.value = " other ";
    el.all("button").find((b) => b.textContent === "Save")!.click();
    await flush();
    expect(api.setRepoEnvironments).toHaveBeenCalledWith("r1", "", "other");
  });

  it("sends an empty text to clear the setting", async () => {
    const { el } = mod.environmentsPart("r1", { admin: true });
    await flush();
    el.all("input").find((i) => i.attrs.id === "preview-env-r1")!.value = "";
    el.all("button").find((b) => b.textContent === "Save")!.click();
    await flush();
    expect(api.setRepoEnvironments).toHaveBeenCalledWith("r1", "", "");
  });

  it("says so when the stored deploys could not be read, and still shows the environments (#1895)", async () => {
    api.repoEnvironments.mockResolvedValue({ environments: [{ name: "staging" }], list: [] });
    const ok = mod.environmentsPart("r1");
    await flush();
    expect(ok.el.textContent).not.toContain("Could not read the stored deploys.");
    api.repoDeploys.mockRejectedValue(new Error("x"));
    const { el } = mod.environmentsPart("r1");
    await flush();
    expect(el.textContent).toContain("Could not read the stored deploys.");
    expect(el.textContent).toContain("staging");
  });

  it("shows a user who is not an admin a line, and no field", async () => {
    const { el } = mod.environmentsPart("r1", { admin: false });
    await flush();
    expect(el.textContent).toContain("Preview environment: preview");
    expect(el.all("input")).toHaveLength(0);
  });
});
