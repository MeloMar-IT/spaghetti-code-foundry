import { ContractFailure, type ContractCase } from "../work-sources/contract-suite.js";
import { limitText } from "../work-sources/contract.js";
import { outsideGateAnswerProblem, outsideGateProblem, type OutsideGate, type OutsideGateAnswer, type OutsideGateRequest } from "./outside-gates.js";

/**
 * The outside gate contract as a test suite (#1772, part 6 of #1644). `outsideGateContract()` returns cases ({ name, run });
 * a plugin author gives each one to their test runner. It imports no test framework. The cases call the gate directly, with their
 * own deadline, so the error text of the gate reaches the author's test output. Asking must not cause external effects.
 */

/** What the author's `make()` builds, fresh for each case. */
export interface OutsideGateContractSubject {
  /** The gate under test. */
  gate: OutsideGate;
  /** What to change in the default request so that the gate passes it. */
  passed: Partial<OutsideGateRequest>;
  /** The same for a request the gate refuses (with a reason). */
  refused: Partial<OutsideGateRequest>;
  /** The same for a request that still waits. */
  pending: Partial<OutsideGateRequest>;
}

export interface OutsideGateContractOptions {
  /** One deadline for a whole case, the making of the subject included: 1 to 30000 ms, default 4000. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 4000;
const MAX_TIMEOUT_MS = 30_000;
const ERROR_TEXT_MAX = 300;
// eslint-disable-next-line no-control-regex
const CONTROL_ALL = /[\u0000-\u001f\u007f-\u009f]/g;
const DEFAULT_REQUEST: OutsideGateRequest = { wait: "checks", runId: "scf-contract-run", flow: "scf-contract", workspace: "default", step: "gate", visit: 1, attempt: 1 };

type Make = () => OutsideGateContractSubject | PromiseLike<OutsideGateContractSubject>;

const clip = (s: string, max = ERROR_TEXT_MAX): string => {
  const t = s.replace(CONTROL_ALL, " ");
  return t.length > max ? `${t.slice(0, max)}...` : t;
};
const errorText = (e: unknown): string => clip(e instanceof Error ? e.message : String(e));

/** One run of one case: the deadline of the whole case, and the checked calls. */
class Run {
  private readonly end: number;
  private gate: OutsideGate | undefined;
  constructor(private readonly timeoutMs: number) {
    this.end = performance.now() + timeoutMs;
  }
  private get label(): string {
    const n = this.gate?.name;
    return typeof n === "string" ? `outside gate "${clip(n, 40)}": ` : "";
  }
  fail(message: string): ContractFailure {
    return new ContractFailure(`${this.label}${message}`);
  }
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
  async make(make: Make): Promise<OutsideGateContractSubject> {
    let raw: unknown;
    try {
      raw = await this.within("making the subject", () => make());
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      throw new ContractFailure(`the subject could not be made: ${m.replace(/^making the subject threw: /, "")}`);
    }
    const bad = subjectProblem(raw);
    if (bad) throw new ContractFailure(`the subject is not valid: ${bad}`);
    const subject = raw as OutsideGateContractSubject;
    this.gate = subject.gate;
    return subject;
  }
  /** Asks the gate and checks the shape of the answer. */
  async ask(request: OutsideGateRequest): Promise<OutsideGateAnswer> {
    const g = this.gate;
    if (!g) throw new ContractFailure("the subject is not made yet");
    const got = await this.within(`ask(${clip(JSON.stringify(request), 120)})`, (sig) => g.ask(Object.freeze({ ...request }), sig));
    const bad = outsideGateAnswerProblem(got);
    if (bad) throw this.fail(`ask() gave an answer that is not valid (${clip(bad, 120)})`);
    return got as OutsideGateAnswer;
  }
  gateProblem(): string | undefined {
    return outsideGateProblem(this.gate);
  }
}

function subjectProblem(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object") return "make() must answer an object";
  const s = raw as Partial<OutsideGateContractSubject>;
  if (!s.gate || typeof s.gate !== "object") return "gate is missing";
  for (const k of ["passed", "refused", "pending"] as const) {
    const v = s[k];
    if (!v || typeof v !== "object" || Array.isArray(v)) return `${k} must be an object (what to change in the request)`;
  }
  return undefined;
}

const requestOf = (change: Partial<OutsideGateRequest>): OutsideGateRequest => ({ ...DEFAULT_REQUEST, ...change });

/**
 * The cases a gate must pass. `make` builds a fresh subject for each case run. The cases check the gate's name, what it answers
 * for a request it passes, one it refuses (with a reason) and one that waits, and that a settled answer does not change.
 */
export function outsideGateContract(make: Make, options?: OutsideGateContractOptions): ContractCase[] {
  if (typeof make !== "function") throw new TypeError("outsideGateContract(make): make must be a function that builds the subject");
  const t = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (typeof t !== "number" || !Number.isInteger(t) || t < 1 || t > MAX_TIMEOUT_MS) throw new TypeError(`outsideGateContract: timeoutMs must be a whole number from 1 to ${MAX_TIMEOUT_MS}`);
  const mk = async (): Promise<{ run: Run; subject: OutsideGateContractSubject }> => {
    const run = new Run(t);
    return { run, subject: await run.make(make) };
  };
  const cases: ContractCase[] = [
    {
      name: "has a valid name and an ask function",
      async run() {
        const { run } = await mk();
        const bad = run.gateProblem();
        if (bad) throw run.fail(`is not an outside gate: ${bad}`);
      },
    },
    {
      name: "passes the request it should pass",
      async run() {
        const { run, subject } = await mk();
        const a = await run.ask(requestOf(subject.passed));
        if (a.state !== "passed") throw run.fail(`ask() should answer "passed" for the request in \`passed\`, but answered "${a.state}"`);
      },
    },
    {
      name: "refuses the request it should refuse, with a reason",
      async run() {
        const { run, subject } = await mk();
        const a = await run.ask(requestOf(subject.refused));
        if (a.state !== "refused") throw run.fail(`ask() should answer "refused" for the request in \`refused\`, but answered "${a.state}"`);
        if (!a.reason || a.reason === "no reason given") throw run.fail("ask() refused without a reason: a refusal needs a reason a person can read");
      },
    },
    {
      name: "answers pending for a request that still waits",
      async run() {
        const { run, subject } = await mk();
        const a = await run.ask(requestOf(subject.pending));
        if (a.state !== "pending") throw run.fail(`ask() should answer "pending" for the request in \`pending\`, but answered "${a.state}"`);
      },
    },
    {
      name: "keeps a settled answer when asked again",
      async run() {
        const { run, subject } = await mk();
        for (const [what, change] of [["passed", subject.passed], ["refused", subject.refused]] as const) {
          const first = await run.ask(requestOf(change));
          if (first.state === "pending") continue; // another case says what this request must answer
          const again = await run.ask({ ...requestOf(change), attempt: 2 });
          if (again.state !== first.state) throw run.fail(`ask() answered "${first.state}" and then "${again.state}" for the same request (${what}): a settled answer must not change`);
        }
      },
    },
  ];
  return cases;
}
