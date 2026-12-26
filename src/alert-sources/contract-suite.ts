import { ContractFailure, type ContractCase } from "../work-sources/contract-suite.js";
import { limitText } from "../work-sources/contract.js";
import { MAX_ALERTS_PER_POLL, MAX_ALERT_KEY, alertSourceProblem, pluginAlertProblem } from "./contract.js";
import type { AlertSource, PluginAlert } from "./contract.js";

/**
 * The alert source contract as a test suite (#1774, part 8 of #1644). `alertSourceContract()` returns cases ({ name, run });
 * a plugin author gives each one to their test runner. It imports no test framework. The cases call `poll` directly, with their
 * own deadline, so the error text of the source reaches the author's test output.
 */

/** What the author's `make()` builds, fresh for each case. */
export interface AlertSourceContractSubject {
  /** The source under test. */
  source: AlertSource;
  /** The key of an alert the fixture has firing now, and through the whole case. */
  firing: string;
}

export interface AlertSourceContractOptions {
  /** One deadline for a whole case, the making of the subject included: 1 to 30000 ms, default 4000. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 4000;
const MAX_TIMEOUT_MS = 30_000;
const ERROR_TEXT_MAX = 300;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_ALL = /[\u0000-\u001f\u007f-\u009f]/g;

type Make = () => AlertSourceContractSubject | PromiseLike<AlertSourceContractSubject>;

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

/** One run of one case: the deadline of the whole case, and the checked polls. */
class Run {
  private readonly end: number;
  private source: AlertSource | undefined;
  constructor(private readonly timeoutMs: number) {
    this.end = performance.now() + timeoutMs;
  }
  private get label(): string {
    const n = this.source?.name;
    return typeof n === "string" ? `alert source "${clip(n, 40)}": ` : "";
  }
  fail(message: string): ContractFailure {
    return new ContractFailure(`${this.label}${message}`);
  }
  /** Runs `work` against the case deadline; a throw or a late answer is a failure that names `what`. */
  private async within(what: string, work: (signal: AbortSignal) => unknown): Promise<unknown> {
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
  async make(make: Make): Promise<AlertSourceContractSubject> {
    let raw: unknown;
    try {
      raw = await this.within("making the subject", () => make());
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      throw new ContractFailure(`the subject could not be made: ${m.replace(/^making the subject threw: /, "")}`);
    }
    const bad = subjectProblem(raw);
    if (bad) throw new ContractFailure(`the subject is not valid: ${bad}`);
    const subject = raw as AlertSourceContractSubject;
    this.source = subject.source;
    return subject;
  }
  private src(): AlertSource {
    if (!this.source) throw new ContractFailure("the subject is not made yet");
    return this.source;
  }
  poll(): Promise<unknown> {
    const s = this.src();
    return this.within("poll()", (sig) => s.poll(sig));
  }
  sourceProblem(): string | undefined {
    return alertSourceProblem(this.src());
  }
}

function subjectProblem(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object") return "make() must answer an object";
  const s = raw as Partial<AlertSourceContractSubject>;
  if (!s.source || typeof s.source !== "object") return "source is missing";
  if (typeof s.firing !== "string" || s.firing.length < 1 || s.firing.length > MAX_ALERT_KEY || CONTROL.test(s.firing)) {
    return `firing must be the key of an alert, 1 to ${MAX_ALERT_KEY} characters without control characters`;
  }
  return undefined;
}

async function pollOk(r: Run): Promise<PluginAlert[]> {
  const v = await r.poll();
  if (!Array.isArray(v)) throw r.fail(`poll() answered ${shown(v)}, not a list`);
  if (v.length > MAX_ALERTS_PER_POLL) throw r.fail(`poll() answered ${v.length} alerts, more than ${MAX_ALERTS_PER_POLL}`);
  const seen = new Set<string>();
  return v.map((x, i) => {
    const problem = pluginAlertProblem(x);
    if (problem) throw r.fail(`poll() answered an alert that is not valid at [${i}]: ${problem}`);
    const a = x as PluginAlert;
    if (seen.has(a.key)) throw r.fail(`poll() answered the key ${JSON.stringify(clip(a.key, 60))} twice`);
    seen.add(a.key);
    return a;
  });
}

interface Def {
  name: string;
  run: (r: Run, s: AlertSourceContractSubject) => Promise<void>;
}

const DEFS: readonly Def[] = [
  {
    name: "has a valid name and a poll function",
    run: async (r) => {
      const problem = r.sourceProblem();
      if (problem) throw r.fail(problem);
    },
  },
  {
    name: "answers a list of valid alerts",
    run: async (r) => {
      await pollOk(r);
    },
  },
  {
    name: "answers the alert that fires",
    run: async (r, s) => {
      const alerts = await pollOk(r);
      if (!alerts.some((a) => a.key === s.firing)) throw r.fail(`poll() did not answer the alert with the key ${JSON.stringify(clip(s.firing, 60))}, which is firing`);
    },
  },
  {
    name: "answers the same key on the next poll",
    run: async (r, s) => {
      await pollOk(r);
      const again = await pollOk(r);
      if (!again.some((a) => a.key === s.firing)) throw r.fail(`the second poll() did not answer the key ${JSON.stringify(clip(s.firing, 60))} again; the same alert needs the same key`);
    },
  },
];

/**
 * The contract cases for an alert source. `make` builds a fresh subject for each case, when the case runs.
 * Give each case to your test runner, for example `for (const c of alertSourceContract(make)) it(c.name, () => c.run());`.
 * A broken rule rejects with ContractFailure. Throws TypeError at once for a bad argument.
 */
export function alertSourceContract(make: Make, options?: AlertSourceContractOptions): ContractCase[] {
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
