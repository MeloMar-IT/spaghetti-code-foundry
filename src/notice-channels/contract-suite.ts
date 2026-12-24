import { ContractFailure } from "../work-sources/contract-suite.js";
import type { ContractCase } from "../work-sources/contract-suite.js";
import { limitText } from "../work-sources/contract.js";
import { noticeChannelProblem } from "./contract.js";
import type { ChannelNotice, NoticeChannel } from "./contract.js";

/**
 * The notice channel contract as a test suite (#1773, part 7 of #1644). `noticeChannelContract()` returns cases ({ name, run });
 * a plugin author gives each one to their test runner. It imports no test framework. The cases call the channel directly, with
 * their own deadline, so the error text of the channel reaches the author's test output. Point `channel` at a disposable
 * target: the cases send real notices.
 */

/** What the author's `make()` builds, fresh for each case. */
export interface NoticeChannelContractSubject {
  /** The channel under test. */
  channel: NoticeChannel;
  /** The same kind of channel, set up so delivery fails (for example a wrong address). It must answer false. */
  failing: NoticeChannel;
  /** Optional: how many notices the far end of `channel` got so far. When given, each delivered notice must raise it by 1. */
  received?: () => number | PromiseLike<number>;
}

export interface NoticeChannelContractOptions {
  /** One deadline for a whole case, the making of the subject included: 1 to 30000 ms, default 4000. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 4000;
const MAX_TIMEOUT_MS = 30_000;
const ERROR_TEXT_MAX = 300;
// eslint-disable-next-line no-control-regex
const CONTROL_ALL = /[\u0000-\u001f\u007f-\u009f]/g;

type Make = () => NoticeChannelContractSubject | PromiseLike<NoticeChannelContractSubject>;

const clip = (s: string, max = ERROR_TEXT_MAX): string => {
  const t = s.replace(CONTROL_ALL, " ");
  return t.length > max ? `${t.slice(0, max)}...` : t;
};
const errorText = (e: unknown): string => clip(e instanceof Error ? e.message : String(e));
const shown = (v: unknown): string => {
  if (typeof v === "string") return JSON.stringify(clip(v, 60));
  if (typeof v === "object" && v !== null) return Array.isArray(v) ? "an array" : "an object";
  return clip(String(v), 60);
};

/** One run of one case: the deadline of the whole case, and the checked calls. */
class Run {
  private readonly end: number;
  private channel: NoticeChannel | undefined;
  constructor(private readonly timeoutMs: number) {
    this.end = performance.now() + timeoutMs;
  }
  private get label(): string {
    const n = this.channel?.name;
    return typeof n === "string" ? `notice channel "${clip(n, 40)}": ` : "";
  }
  fail(message: string): ContractFailure {
    return new ContractFailure(`${this.label}${message}`);
  }
  /** Runs `work` against the case deadline; a throw or a late answer is a failure that names `what`. */
  async within(what: string, work: (signal: AbortSignal) => unknown): Promise<unknown> {
    const remaining = this.end - performance.now();
    const late = () => this.fail(`${what} did not answer within ${limitText(this.timeoutMs)}`);
    if (remaining <= 0) throw late();
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve("timeout");
      }, Math.max(1, Math.ceil(remaining)));
      timer.unref();
    });
    // a sync throw becomes a rejection; the extra catch marks a rejection after the deadline as handled
    const pending = new Promise<unknown>((resolve) => resolve(work(controller.signal)));
    pending.catch(() => undefined);
    let got: { v: unknown } | "timeout";
    try {
      got = await Promise.race([pending.then((v) => ({ v })), limit]);
    } catch (e) {
      throw this.fail(`${what} threw: ${errorText(e)}`);
    } finally {
      clearTimeout(timer);
    }
    if (got === "timeout" || performance.now() > this.end) {
      controller.abort();
      throw late();
    }
    return got.v;
  }
  async make(make: Make): Promise<NoticeChannelContractSubject> {
    let raw: unknown;
    try {
      raw = await this.within("making the subject", () => make());
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      throw new ContractFailure(`the subject could not be made: ${m.replace(/^making the subject threw: /, "")}`);
    }
    const bad = subjectProblem(raw);
    if (bad) throw new ContractFailure(`the subject is not valid: ${bad}`);
    const subject = raw as NoticeChannelContractSubject;
    this.channel = subject.channel;
    return subject;
  }
  /** Sends a frozen notice through `ch` and answers true or false; anything else is a failure. */
  async send(ch: NoticeChannel, notice: ChannelNotice): Promise<boolean> {
    const frozen = Object.freeze({ ...notice });
    const v = await this.within("send()", (sig) => ch.send(frozen, sig));
    if (typeof v !== "boolean") throw this.fail(`send() answered ${shown(v)}, not true or false`);
    return v;
  }
  /** Counts what the far end got; a bad answer is a failure. */
  async count(received: () => number | PromiseLike<number>): Promise<number> {
    const v = await this.within("received()", () => received());
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw this.fail(`received() answered ${shown(v)}, not a whole number of 0 or more`);
    return v;
  }
  shape(): string | undefined {
    if (!this.channel) throw new ContractFailure("the subject is not made yet");
    return noticeChannelProblem(this.channel);
  }
}

function subjectProblem(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object") return "make() must answer an object";
  const s = raw as Partial<NoticeChannelContractSubject>;
  if (!s.channel || typeof s.channel !== "object") return "channel is missing";
  if (!s.failing || typeof s.failing !== "object") return "failing is missing";
  if (s.received !== undefined && typeof s.received !== "function") return "received must be a function";
  return undefined;
}

/** Sends `notice` through the channel; true must come back, and the far end must have got exactly one more. */
async function delivered(r: Run, s: NoticeChannelContractSubject, notice: ChannelNotice): Promise<void> {
  const before = s.received ? await r.count(s.received) : 0;
  if (!(await r.send(s.channel, notice))) throw r.fail("send() answered false for a notice it should deliver");
  if (!s.received) return;
  const rose = (await r.count(s.received)) - before;
  if (rose !== 1) throw r.fail(`received() rose by ${rose} after send() answered true, not by 1`);
}

interface Def {
  name: string;
  run: (r: Run, s: NoticeChannelContractSubject) => Promise<void>;
}

const DEFS: readonly Def[] = [
  {
    name: "has a valid name and a send function",
    run: async (r) => {
      const problem = r.shape();
      if (problem) throw r.fail(problem);
    },
  },
  {
    name: "sends a notice with a link and answers true",
    run: (r, s) => delivered(r, s, { title: "scf contract: with a link", message: "scf contract: a notice", url: "https://example.com/scf-contract" }),
  },
  {
    name: "sends a notice without a link and answers true",
    run: (r, s) => delivered(r, s, { title: "scf contract: without a link", message: "scf contract: a notice" }),
  },
  {
    name: "sends text with markup characters and answers true",
    run: (r, s) => delivered(r, s, { title: "scf contract: A & B <c>", message: "scf contract: <x> | *y* _z_ `code`" }),
  },
  {
    name: "sends a message of 600 characters and answers true",
    run: (r, s) => delivered(r, s, { title: "scf contract: a long message", message: "x".repeat(600) }),
  },
  {
    name: "answers false, without throwing, when it cannot deliver",
    run: async (r, s) => {
      if (await r.send(s.failing, { title: "scf contract: cannot deliver", message: "scf contract: a notice" })) {
        throw r.fail("send() answered true for a channel set up to fail");
      }
    },
  },
];

/**
 * The contract cases for a notice channel. `make` builds a fresh subject for each case, when the case runs.
 * Give each case to your test runner, for example `for (const c of noticeChannelContract(make)) it(c.name, () => c.run());`.
 * A broken rule rejects with ContractFailure. Throws TypeError at once for a bad argument.
 */
export function noticeChannelContract(make: Make, options?: NoticeChannelContractOptions): ContractCase[] {
  if (typeof make !== "function") throw new TypeError("make must be a function");
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError(`timeoutMs must be a whole number from 1 to ${MAX_TIMEOUT_MS}`);
  }
  return DEFS.map((d) => ({
    name: d.name,
    async run(): Promise<void> {
      const r = new Run(timeoutMs);
      const subject = await r.make(make);
      await d.run(r, subject);
    },
  }));
}
