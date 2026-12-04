import { afterEach, describe, expect, it, vi } from "vitest";
import { loadChannelRecord, noteName, saveChannelRecord, channelFileFor, type ChannelGh, type Verdict } from "../src/self-update-channel.js";
import { saveUpdateState } from "../src/self-update-state.js";
import { fakeChannelGh, fixture, removeFixtures, sha7, updater, type Fx } from "./helpers/self-update.js";

// The stable channel and the publishing of the early channel, with local git repositories and a fake GitHub.
afterEach(removeFixtures);

const config = () => ({ enabled: true, repo: "acme/foundry", channel: "stable" as const });
const note = (c: string, v: Verdict = "good") => noteName(c, v);

function stable(f: Fx, names: string[], over: Partial<ChannelGh> = {}) {
  return updater(f, { config, checkEveryMs: 0, channelGh: fakeChannelGh({ noteNames: async () => names, ...over }) });
}
const text = (t: ReturnType<typeof updater>) => t.u.view().update?.text;

describe("a stable install", () => {
  it("installs the newest commit with a good note and no bad note, not the tip", async () => {
    const f = fixture();
    const c2 = f.publish({ "app.txt": "v2\n" });
    const c3 = f.publish({ "app.txt": "v3\n" });
    f.publish({ "app.txt": "v4\n" });
    // a tested commit without a good note is not taken
    saveUpdateState({ tested: { commit: c3, at: "x" } }, f.file);
    const t = stable(f, [note(c2), note(c3), note(c3, "bad")]);
    await t.u.tick(true);
    await t.u.tick(true);
    expect(f.head()).toBe(c2);
  });

  it("does not install a commit that was marked bad while it waited, and restarts", async () => {
    const f = fixture();
    const before = f.head();
    const c2 = f.publish({ "app.txt": "v2\n" });
    const names = [note(c2)];
    const t = stable(f, names);
    t.idle = false;
    await t.u.tick(true);
    expect(t.drained).toBe(1);
    names.push(note(c2, "bad"));
    t.idle = true;
    await t.u.tick(true);
    expect(f.head()).toBe(before);
    expect(t.exits).toHaveLength(1);
    expect(text(t)).toContain(`(${sha7(c2)}): it was marked bad`);
  });

  it("says why it waits, and works again after a timeout", async () => {
    const f = fixture();
    const c2 = f.publish({ "app.txt": "v2\n" });
    const noteNames = vi.fn<ChannelGh["noteNames"]>()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(Object.assign(new Error("timed out"), { killed: true }))
      .mockResolvedValue([note(c2)]);
    const t = stable(f, [], { noteNames });
    await t.u.tick(true);
    expect(text(t)).toContain("no newer commit of main has run well on an early install yet");
    expect(t.u.view().update?.waiting).toBe(true);
    await t.u.tick(true);
    expect(text(t)).toBe("Self-update does nothing: the update notes of acme/foundry could not be read.");
    await t.u.tick(true);
    await t.u.tick(true);
    expect(f.head()).toBe(c2);
    expect(t.logs).toContain("self-update: this Foundry takes the stable channel (set in the config)");
  });

  it("installs nothing when the note does not verify", async () => {
    const f = fixture();
    const before = f.head();
    const c2 = f.publish({ "app.txt": "v2\n" });
    const t = stable(f, [note(c2)], { verifyGood: async () => ({ ok: false, why: "not signed" }) });
    await t.u.tick(true);
    expect(f.head()).toBe(before);
    expect(t.drained).toBe(0);
    expect(t.logs.join("\n")).toContain("could not be verified (not signed)");
  });
});

describe("an early install publishes", () => {
  const BAD = "b".repeat(40);

  it("sends a verdict again until its asset is there", async () => {
    const f = fixture();
    const record = channelFileFor(f.file);
    saveChannelRecord({ pending: [{ commit: BAD, verdict: "bad", why: "rollback", tries: 0 }], done: [] }, record);
    let now = Date.now();
    const names: string[] = [];
    const dispatch = vi.fn<ChannelGh["dispatch"]>().mockRejectedValueOnce(new Error("no network")).mockResolvedValue(undefined);
    const t = updater(f, { now: () => now, checkEveryMs: 0, channelGh: fakeChannelGh({ noteNames: async () => names, dispatch }) });
    const round = async (minutes: number) => {
      now += minutes * 60_000;
      await t.u.tick(true);
      return dispatch.mock.calls.length;
    };
    expect(await round(0)).toBe(1);
    expect(await round(29)).toBe(1);
    expect(await round(2)).toBe(2);
    // accepted, but the run failed or was cancelled: no asset, so again after a longer wait
    expect(await round(59)).toBe(2);
    expect(await round(2)).toBe(3);
    names.push(note(BAD, "bad"));
    expect(await round(600)).toBe(3);
    expect(loadChannelRecord(record)).toEqual({ pending: [], done: [{ commit: BAD, verdict: "bad" }] });
  });

  it("records a rollback when it looks at the running version", () => {
    const f = fixture();
    saveUpdateState({ failed: { commit: BAD, stage: "start", at: "x", back: f.head(), backOk: true } }, f.file);
    const t = updater(f);
    t.u.observe();
    expect(loadChannelRecord(channelFileFor(f.file)).pending).toMatchObject([{ commit: BAD, verdict: "bad" }]);
  });
});
