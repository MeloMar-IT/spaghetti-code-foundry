import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  MAX_WAITING_SENDS,
  disposeNoticeChannels,
  noticeChannelProblem,
  readNoticeChannel,
  suppliedNoticeChannels,
  supplyNoticeChannel,
  type ChannelNotice,
  type NoticeChannel,
} from "../src/notice-channels/contract.js";
import { noticeChannelContract, type NoticeChannelContractSubject } from "../src/notice-channels/contract-suite.js";
import { ContractFailure } from "../src/work-sources/contract-suite.js";
import { builtInChannels, deliver, desktopPossible, hasChannel, slackChannel } from "../src/notify.js";
import { loadPlugins, PluginLoadError, type PluginApi, type PluginEntry, type PluginRegistry } from "../src/plugins/load.js";

interface FakeOptions {
  name?: string;
  answer?: unknown;
  throws?: boolean;
  hang?: boolean;
  mutate?: boolean;
  skipSend?: boolean;
}
/** A fake channel: records what it got; the options break it in one way. */
function fakeNoticeChannel(o: FakeOptions = {}): { channel: NoticeChannel; sent: ChannelNotice[]; signals: AbortSignal[] } {
  const sent: ChannelNotice[] = [];
  const signals: AbortSignal[] = [];
  const channel: NoticeChannel = {
    name: o.name ?? "fake",
    send(n, signal) {
      signals.push(signal);
      if (o.throws) throw new Error("SECRET-PLUGIN-TEXT");
      if (o.hang) return new Promise<boolean>(() => {});
      if (o.mutate) (n as { title: string }).title = "changed";
      if (!o.skipSend) sent.push(n);
      return ("answer" in o ? o.answer : true) as boolean;
    },
  };
  return { channel, sent, signals };
}

const OWNER = "test-owner";
const OWNER2 = "test-owner-2";
afterEach(() => {
  disposeNoticeChannels(OWNER);
  disposeNoticeChannels(OWNER2);
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const notice = { title: "T", message: "M" };
const supply = (channel: NoticeChannel, owner = OWNER, reports: string[] = []) => supplyNoticeChannel({ owner, plugin: "p", channel, report: (r) => void reports.push(r) });

// local servers that stand in for Slack
let okServer: Server;
let failServer: Server;
let okUrl = "";
let failUrl = "";
const bodies: string[] = [];
const listen = (status: number, store?: string[]): Promise<Server> =>
  new Promise((resolve) => {
    const s = createServer((req, res) => {
      let b = "";
      req.on("data", (c: Buffer) => (b += c.toString()));
      req.on("end", () => {
        store?.push(b);
        res.statusCode = status;
        res.end("ok");
      });
    });
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
const urlOf = (s: Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}/hook`;
beforeAll(async () => {
  okServer = await listen(200, bodies);
  failServer = await listen(500);
  okUrl = urlOf(okServer);
  failUrl = urlOf(failServer);
});
afterAll(async () => {
  await Promise.all([okServer, failServer].map((s) => new Promise<void>((r) => s.close(() => r()))));
});

describe("the contract and the guard", () => {
  it("checks the shape in fixed words", () => {
    expect(noticeChannelProblem(null)).toBe("the channel must be an object");
    expect(noticeChannelProblem({ send: () => true })).toBe("the channel needs a name");
    expect(noticeChannelProblem({ name: "Up", send: () => true })).toContain("lower-case");
    expect(noticeChannelProblem({ name: "a".repeat(41), send: () => true })).toContain("lower-case");
    expect(noticeChannelProblem({ name: "x" })).toBe("send() is missing");
    expect(noticeChannelProblem({ name: "x", send: 1 })).toBe("send must be a function");
    expect(noticeChannelProblem(fakeNoticeChannel().channel)).toBeUndefined();
  });
  it("refuses the built-in names only when a plugin supplies them", () => {
    for (const name of ["desktop", "slack", "mail", "command"]) {
      expect(readNoticeChannel({ name, send: () => true })).toEqual({ problem: `the name "${name}" is a built-in channel` });
      expect(noticeChannelProblem({ name, send: () => true })).toBeUndefined();
    }
  });
  it("reads each part once and reports a getter that throws", () => {
    expect(
      readNoticeChannel({
        get name(): string {
          throw new Error("x");
        },
        send: () => true,
      }),
    ).toEqual({ problem: "the channel could not be read" });
    let reads = 0;
    const r = readNoticeChannel({
      get name() {
        reads++;
        return reads === 1 ? "fake" : "slack";
      },
      send: () => true,
    });
    expect(reads).toBe(1);
    expect("channel" in r && r.channel.name).toBe("fake");
  });
  it("works with a channel that keeps state in its fields", async () => {
    class Counting {
      readonly name = "counting";
      #n = 0;
      get count() {
        return this.#n;
      }
      send(): boolean {
        this.#n++;
        return true;
      }
    }
    const c = new Counting();
    const r = readNoticeChannel(c);
    if (!("channel" in r)) throw new Error(r.problem);
    supply(r.channel);
    expect(await suppliedNoticeChannels()[0]!.send(notice)).toBe(true);
    expect(c.count).toBe(1);
  });
  it("supplies, refuses a taken name and disposes", async () => {
    const f = fakeNoticeChannel();
    expect(supply(f.channel)).toBe("ok");
    const handles = suppliedNoticeChannels();
    expect(handles.map((h) => [h.name, h.plugin])).toEqual([["fake", "p"]]);
    expect(supply(fakeNoticeChannel().channel, OWNER2)).toEqual({ taken: "p" });
    disposeNoticeChannels(OWNER);
    expect(suppliedNoticeChannels()).toEqual([]);
    expect(await handles[0]!.send(notice)).toBe(false);
    expect(f.sent).toEqual([]);
  });
  it("hands on a frozen copy and drops a link that is not http(s)", async () => {
    const f = fakeNoticeChannel();
    supply(f.channel);
    const h = suppliedNoticeChannels()[0]!;
    const mine = { title: "T", message: "M", url: "https://x/y" };
    expect(await h.send(mine)).toBe(true);
    for (const url of ["javascript:alert(1)", "ftp://x", "https://a b"]) await h.send({ ...notice, url });
    expect(f.sent[0]).toEqual(mine);
    expect(f.sent[0]).not.toBe(mine);
    expect(Object.isFrozen(f.sent[0])).toBe(true);
    expect(f.sent.slice(1).map((n) => n.url)).toEqual([undefined, undefined, undefined]);
    expect(f.signals[0]).toBeInstanceOf(AbortSignal);
  });
  it("answers false and reports once, in fixed words, for a throw, an invalid answer and a mutation", async () => {
    for (const o of [{ throws: true }, { answer: "yes" }, { answer: undefined }, { answer: 1 }]) {
      const reports: string[] = [];
      supply(fakeNoticeChannel(o).channel, OWNER, reports);
      const h = suppliedNoticeChannels()[0]!;
      expect(await h.send(notice)).toBe(false);
      expect(await h.send(notice)).toBe(false);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatch(/^notice channel "fake": send\(\) (failed|gave an answer that is not valid)$/);
      expect(reports[0]).not.toContain("SECRET");
      disposeNoticeChannels(OWNER);
    }
  });
  it("treats a plain false as not delivered and not a problem", async () => {
    const reports: string[] = [];
    supply(fakeNoticeChannel({ answer: false }).channel, OWNER, reports);
    expect(await suppliedNoticeChannels()[0]!.send(notice)).toBe(false);
    expect(reports).toEqual([]);
  });
  it("answers false on a rejection", async () => {
    const reports: string[] = [];
    supply({ name: "rej", send: () => Promise.reject(new Error("SECRET-PLUGIN-TEXT")) }, OWNER, reports);
    expect(await suppliedNoticeChannels()[0]!.send(notice)).toBe(false);
    expect(reports).toEqual(['notice channel "rej": send() failed']);
  });
  it("stops a send that is too slow and aborts its signal", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = fakeNoticeChannel({ hang: true });
    const reports: string[] = [];
    supply(f.channel, OWNER, reports);
    const p = suppliedNoticeChannels({ timeoutMs: 20 })[0]!.send(notice);
    await vi.advanceTimersByTimeAsync(20);
    expect(await p).toBe(false);
    expect(reports).toEqual(['notice channel "fake": send() did not answer within 20 ms']);
    expect(f.signals[0]!.aborted).toBe(true);
  });
  it("refuses a send beyond the cap without calling the channel", async () => {
    const f = fakeNoticeChannel({ hang: true });
    const reports: string[] = [];
    supply(f.channel, OWNER, reports);
    const h = suppliedNoticeChannels({ timeoutMs: 5000 })[0]!;
    const waiting = Array.from({ length: MAX_WAITING_SENDS }, () => h.send(notice));
    expect(f.signals).toHaveLength(MAX_WAITING_SENDS);
    expect(await h.send(notice)).toBe(false);
    expect(f.signals).toHaveLength(MAX_WAITING_SENDS);
    expect(reports).toEqual([`notice channel "fake": send() has ${MAX_WAITING_SENDS} sends waiting`]);
    disposeNoticeChannels(OWNER); // aborts the waiting sends
    expect(await Promise.all(waiting)).toEqual(Array(MAX_WAITING_SENDS).fill(false));
    expect(f.signals.every((s) => s.aborted)).toBe(true);
  });
  it("does not report success that comes after disposal", async () => {
    let finish: (v: boolean) => void = () => {};
    supply({ name: "late", send: () => new Promise<boolean>((r) => (finish = r)) });
    const p = suppliedNoticeChannels()[0]!.send(notice);
    disposeNoticeChannels(OWNER);
    finish(true);
    expect(await p).toBe(false);
  });
});

describe("the built-in channels and deliver", () => {
  it("sends Slack the same body as before", async () => {
    bodies.length = 0;
    const ok = await slackChannel(okUrl).send({ title: "A & B", message: "<x> y", url: "https://x/y" }, new AbortController().signal);
    expect(ok).toBe(true);
    expect(JSON.parse(bodies[0]!)).toEqual({ text: "*A &amp; B*\n&lt;x&gt; y\n<https://x/y|Open>" });
    expect(await slackChannel(failUrl).send(notice, new AbortController().signal)).toBe(false);
  });
  it("picks the built-in channels from the settings", () => {
    expect(builtInChannels({ macos: false } as never)).toEqual([]);
    expect(builtInChannels({ macos: false, slack_webhook: okUrl } as never).map((c) => c.name)).toEqual(["slack"]);
    expect(builtInChannels({ macos: true } as never).map((c) => c.name)).toEqual(desktopPossible() ? ["desktop"] : []);
  });
  it("cancels the Slack request when the signal is aborted", async () => {
    const seen: AbortSignal[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
      const s = (init as RequestInit).signal!;
      seen.push(s);
      return new Promise((_resolve, reject) => s.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    });
    const c = new AbortController();
    const p = slackChannel(okUrl).send(notice, c.signal);
    c.abort();
    expect(await p).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.aborted).toBe(true);
  });
  it("sends to Slack and to a plugin channel", async () => {
    bodies.length = 0;
    const f = fakeNoticeChannel();
    supply(f.channel);
    expect(await deliver(notice, { macos: false, slack_webhook: okUrl } as never)).toBe(true);
    expect(bodies).toHaveLength(1);
    expect(f.sent).toHaveLength(1);
  });
  it("is true when one channel got it and false when none did", async () => {
    supply(fakeNoticeChannel().channel);
    expect(await deliver(notice, { macos: false, slack_webhook: failUrl } as never)).toBe(true);
    disposeNoticeChannels(OWNER);
    supply(fakeNoticeChannel({ answer: false }).channel);
    expect(await deliver(notice, { macos: false } as never)).toBe(false);
    disposeNoticeChannels(OWNER);
    expect(await deliver(notice, { macos: false } as never)).toBe(false);
  });
  it("has a channel with only a plugin channel, until it is disposed", () => {
    const cfg = { macos: false } as never;
    expect(hasChannel(cfg)).toBe(false);
    supply(fakeNoticeChannel().channel);
    expect(hasChannel(cfg)).toBe(true);
    disposeNoticeChannels(OWNER);
    expect(hasChannel(cfg)).toBe(false);
  });
});

describe("api.noticeChannel", () => {
  const loaded: PluginRegistry[] = [];
  afterEach(() => {
    for (const r of loaded.splice(0)) r.dispose?.();
  });
  const entry = (module: string): PluginEntry => ({ module, options: {} });
  const load = async (registers: ((api: PluginApi) => unknown)[]): Promise<PluginRegistry> => {
    const reg = await loadPlugins(registers.map((_, i) => entry(`/abs/p${i}.mjs`)), {
      blockedDirs: [],
      resolve: (s) => s,
      importModule: async (url) => ({ register: registers[Number(/p(\d+)\.mjs/.exec(url)![1])] }),
    });
    loaded.push(reg);
    return reg;
  };
  const failure = async (p: Promise<unknown>): Promise<Error> => {
    try {
      await p;
    } catch (e) {
      return e as Error;
    }
    throw new Error("expected a failure");
  };
  const invalid = (c: unknown): NoticeChannel => c as NoticeChannel;

  it("registers, lists and disposes; the api version is 0.10", async () => {
    let version = "";
    const reg = await load([
      (api) => {
        version = api.version;
        api.noticeChannel(fakeNoticeChannel().channel);
      },
    ]);
    expect(version).toBe("0.10");
    expect(reg.plugins[0]!.registered).toEqual([{ point: "notice-channel", name: "fake" }]);
    expect(suppliedNoticeChannels()).toHaveLength(1);
    reg.dispose!();
    expect(suppliedNoticeChannels()).toHaveLength(0);
  });
  it("refuses a channel without send and the name slack, naming the problem", async () => {
    const e1 = await failure(load([(api) => api.noticeChannel(invalid({ name: "x" }))]));
    expect(e1).toBeInstanceOf(PluginLoadError);
    expect(e1.message).toContain("send() is missing");
    const e2 = await failure(load([(api) => api.noticeChannel(fakeNoticeChannel({ name: "slack" }).channel)]));
    expect(e2.message).toContain('the name "slack" is a built-in channel');
  });
  it("refuses a second call and a call after register ended", async () => {
    const e = await failure(
      load([
        (api) => {
          api.noticeChannel(fakeNoticeChannel().channel);
          api.noticeChannel(fakeNoticeChannel({ name: "other" }).channel);
        },
      ]),
    );
    expect(e.message).toContain("only be called once");
    let kept: PluginApi | undefined;
    await load([
      (api) => {
        kept = api;
      },
    ]);
    expect(() => kept!.noticeChannel(fakeNoticeChannel().channel)).toThrow("while register(api) runs");
  });
  it("keeps the first plugin when two use one name, and removes a channel when a later plugin fails", async () => {
    const reg = await load([(api) => api.noticeChannel(fakeNoticeChannel().channel), (api) => api.noticeChannel(fakeNoticeChannel().channel)]);
    expect(reg.problems).toHaveLength(1);
    expect(reg.problems[0]!.reason).toContain('"p0.mjs"');
    expect(suppliedNoticeChannels().map((h) => h.plugin)).toEqual(["p0.mjs"]);
    reg.dispose!();
    await failure(
      load([
        (api) => api.noticeChannel(fakeNoticeChannel().channel),
        () => {
          throw new Error("boom");
        },
      ]),
    );
    expect(suppliedNoticeChannels()).toHaveLength(0);
  });
});

describe("noticeChannelContract", () => {
  const run = async (cases: ReturnType<typeof noticeChannelContract>) => {
    for (const c of cases) await c.run();
  };
  const fakeSubject = (): NoticeChannelContractSubject => {
    const f = fakeNoticeChannel();
    return { channel: f.channel, failing: fakeNoticeChannel({ answer: false }).channel, received: () => f.sent.length };
  };
  const failureOf = async (make: () => NoticeChannelContractSubject, caseIndex: number, timeoutMs?: number): Promise<Error> => {
    const c = noticeChannelContract(make, timeoutMs ? { timeoutMs } : undefined)[caseIndex]!;
    return failure2(c.run());
  };
  /** A case that waits for its deadline: the fake clock moves past it, so no real time passes. */
  const failureAtDeadline = async (make: () => NoticeChannelContractSubject, caseIndex: number, timeoutMs: number): Promise<Error> => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const p = failureOf(make, caseIndex, timeoutMs);
    await vi.advanceTimersByTimeAsync(timeoutMs);
    return p;
  };
  const failure2 = async (p: Promise<unknown>): Promise<Error> => {
    try {
      await p;
    } catch (e) {
      return e as Error;
    }
    throw new Error("expected a failure");
  };

  it("has the six cases in order", () => {
    expect(noticeChannelContract(fakeSubject).map((c) => c.name)).toEqual([
      "has a valid name and a send function",
      "sends a notice with a link and answers true",
      "sends a notice without a link and answers true",
      "sends text with markup characters and answers true",
      "sends a message of 600 characters and answers true",
      "answers false, without throwing, when it cannot deliver",
    ]);
  });
  it("passes for the fake", async () => {
    await expect(run(noticeChannelContract(fakeSubject))).resolves.toBeUndefined();
  });
  it("passes for the Slack channel", async () => {
    const make = (): NoticeChannelContractSubject => {
      const before = bodies.length;
      return { channel: slackChannel(okUrl), failing: slackChannel(failUrl), received: () => bodies.length - before };
    };
    await expect(run(noticeChannelContract(make))).resolves.toBeUndefined();
  });
  it("fails the matching case for a broken channel", async () => {
    const f1 = await failureOf(() => ({ ...fakeSubject(), channel: fakeNoticeChannel({ answer: undefined }).channel }), 1);
    expect(f1).toBeInstanceOf(ContractFailure);
    expect(f1.message).toContain("not true or false");
    const f2 = await failureOf(() => ({ ...fakeSubject(), channel: fakeNoticeChannel({ mutate: true }).channel }), 1);
    expect(f2.message).toContain("send() threw");
    const f3 = await failureOf(() => ({ ...fakeSubject(), failing: fakeNoticeChannel({ throws: true }).channel }), 5);
    expect(f3.message).toContain("send() threw");
    const f4 = await failureOf(() => ({ channel: fakeNoticeChannel({ skipSend: true }).channel, failing: fakeNoticeChannel({ answer: false }).channel, received: () => 0 }), 1);
    expect(f4.message).toContain("rose by 0");
    const f5 = await failureAtDeadline(() => ({ ...fakeSubject(), channel: fakeNoticeChannel({ hang: true }).channel }), 1, 30);
    expect(f5.message).toContain("did not answer within 30 ms");
  });
  it("fails for an invalid subject and throws for bad arguments", async () => {
    const e = await failureOf(() => ({ channel: fakeNoticeChannel().channel }) as never, 0);
    expect(e).toBeInstanceOf(ContractFailure);
    expect(e.message).toContain("the subject is not valid");
    expect(() => noticeChannelContract(1 as never)).toThrow(TypeError);
    expect(() => noticeChannelContract(fakeSubject, { timeoutMs: 0 })).toThrow(TypeError);
    expect(() => noticeChannelContract(fakeSubject, { timeoutMs: 30_001 })).toThrow(TypeError);
  });
});
