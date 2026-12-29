import { z } from "zod";
import { ContractFailure, type ContractCase } from "../work-sources/contract-suite.js";
import { limitText } from "../work-sources/contract.js";
import { WORKSPACE_ID_RE } from "../workspaces/list.js";
import {
  IDENTITY_TIMEOUT_MS,
  frozenIdentityRequest,
  identityAnswerProblem,
  readIdentityAnswer,
  readIdentityRedirect,
  type IdentityProvider,
  type IdentityRequest,
  type Resolution,
} from "./identity.js";

/**
 * The access-system contract as a test suite (#1775, part 9 of #1644). `identityProviderContract()` returns cases ({ name, run });
 * a plugin author gives each one to their test runner. It imports no test framework, so the package needs none.
 * The cases call the provider directly and never take the identity slot. Nothing the provider says (error text, answer values,
 * key names) and nothing of the requests (headers, urls) is put into a failure message: test requests often hold a token.
 */

/** What the author's `make()` builds, fresh for each case. */
export interface IdentityProviderContractSubject {
  /** The provider under test. */
  provider: IdentityProvider;
  /** A request of a signed-in person; the provider answers that person. */
  signedIn: IdentityRequest;
  /** A request with nobody signed in, as the author defines it for this provider. */
  signedOut: IdentityRequest;
  /** The person `signedIn` belongs to. Only `id` is required; the rest is checked when given. */
  person: { id: string; name?: string; role?: "admin" | "user"; workspace?: string; groups?: string[] };
  /** Optional (#2055): a request and the form the provider's site posts. When given, `finish()` must answer a same-site redirect. */
  finish?: { request: IdentityRequest; form: Record<string, string> };
}

export interface IdentityProviderContractOptions {
  /**
   * The limit of making the subject, and of each call to the provider (a call never gets more than the 5 s of the Foundry):
   * 1 to 30000 ms, default 5000. Each step has its own budget, so a case can take several times this.
   */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = IDENTITY_TIMEOUT_MS;
const MAX_TIMEOUT_MS = 30_000;
const SHOWN_MAX = 60;
const MAX_FORM_FIELDS = 20;
// eslint-disable-next-line no-control-regex
const CONTROL_ALL = /[\u0000-\u001f\u007f-\u009f]/g;

type Make = () => IdentityProviderContractSubject | PromiseLike<IdentityProviderContractSubject>;
type Kind = "signed-in" | "signed-out";

const clip = (s: string, max = SHOWN_MAX): string => {
  const t = s.replace(CONTROL_ALL, " ");
  return t.length > max ? `${t.slice(0, max)}...` : t;
};
/** Only for values the suite has checked (ids, roles, workspaces, group names). */
const shown = (v: string): string => JSON.stringify(clip(v));
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

class Run {
  private provider: IdentityProvider | undefined;
  constructor(private readonly timeoutMs: number) {}
  fail(message: string): ContractFailure {
    return new ContractFailure(`identity provider: ${message}`);
  }
  /**
   * Runs `work` with its own budget, so slow but valid calls add up as in production: making the subject gets `timeoutMs`,
   * and every call to the provider (`perCall`) gets `timeoutMs`, but never more than IDENTITY_TIMEOUT_MS, the limit of the
   * Foundry. A throw or a late answer is a failure that names `what`.
   */
  private async within(what: string, work: (signal: AbortSignal) => unknown, perCall: boolean): Promise<unknown> {
    const started = performance.now();
    const limit = perCall ? Math.min(this.timeoutMs, IDENTITY_TIMEOUT_MS) : this.timeoutMs;
    const optionBinds = !perCall || this.timeoutMs <= IDENTITY_TIMEOUT_MS;
    const late = () =>
      this.fail(`${what} did not answer within ${optionBinds ? limitText(this.timeoutMs) : `${limitText(IDENTITY_TIMEOUT_MS)}, the limit of a call`}`);
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve("timeout");
      }, Math.max(1, Math.ceil(limit)));
      timer.unref();
    });
    // a sync throw becomes a rejection; the extra catch marks a rejection after the deadline as handled
    const pending = new Promise<unknown>((resolve) => resolve(work(controller.signal)));
    pending.catch(() => undefined);
    let got: { v: unknown } | "timeout";
    try {
      got = await Promise.race([pending.then((v) => ({ v })), timeout]);
    } catch {
      throw this.fail(`${what} threw an error (its text is not shown)`);
    } finally {
      clearTimeout(timer);
    }
    const now = performance.now();
    if (got === "timeout" || now - started > limit) {
      controller.abort();
      throw late();
    }
    return got.v;
  }
  async make(make: Make): Promise<IdentityProviderContractSubject> {
    let raw: unknown;
    try {
      raw = await this.within("making the subject", () => make(), false);
    } catch (e) {
      const m = e instanceof Error ? e.message : "";
      throw new ContractFailure(`the subject could not be made: ${m.replace(/^identity provider: making the subject /, "")}`);
    }
    const bad = subjectProblem(raw);
    if (bad) throw new ContractFailure(`the subject is not valid: ${bad}`);
    // subjectProblem() has checked the shape of everything the suite reads
    const subject = raw as IdentityProviderContractSubject;
    this.provider = subject.provider;
    return subject;
  }
  resolve(kind: Kind, request: IdentityRequest): Promise<unknown> {
    const p = this.provider;
    if (!p) throw new ContractFailure("the subject is not made yet");
    return this.within(`resolve(${kind} request)`, (sig) => p.resolve(frozenIdentityRequest(request), sig), true);
  }
  /** Calls resolve() for a signed-in request and checks that the answer is a valid person. */
  async person(request: IdentityRequest): Promise<Extract<Resolution, { kind: "user" }>> {
    const call = "resolve(signed-in request)";
    const v = await this.resolve("signed-in", request);
    if (v === undefined) throw this.fail(`${call} answered undefined, not a person`);
    const problem = identityAnswerProblem(v);
    if (problem) throw this.fail(`${call} answered ${v === null ? "null for a signed-in request" : `an answer that is not valid: ${problem}`}`);
    const r = readIdentityAnswer(v);
    if (r.kind !== "user") throw this.fail(`${call} answered an answer that is not valid`);
    return r;
  }
  /** "none" when the provider has no `finish`, "ok" for a function, "bad" for anything else. */
  finishKind(): "none" | "ok" | "bad" {
    const f = (this.provider as { finish?: unknown } | undefined)?.finish;
    return f === undefined ? "none" : typeof f === "function" ? "ok" : "bad";
  }
  finish(request: IdentityRequest, form: Record<string, string>): Promise<unknown> {
    const p = this.provider;
    if (!p || typeof p.finish !== "function") throw new ContractFailure("the subject is not made yet");
    const frozenForm = Object.freeze({ ...form });
    return this.within("finish(posted form)", (sig) => p.finish?.(frozenIdentityRequest(request), frozenForm, sig), true);
  }
  hasResolve(): boolean {
    const p = this.provider as { resolve?: unknown } | undefined;
    return typeof p?.resolve === "function";
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function requestProblem(name: string, r: unknown): string | undefined {
  if (!isObject(r)) return `${name} must be an object`;
  if (typeof r.method !== "string" || typeof r.url !== "string" || typeof r.remoteAddress !== "string") {
    return `${name}.method, ${name}.url and ${name}.remoteAddress must be text`;
  }
  if (!isObject(r.headers)) return `${name}.headers must be an object`;
  for (const [k, v] of Object.entries(r.headers)) {
    if (k !== k.toLowerCase() || typeof v !== "string") return `${name}.headers must have lower-case names and text values`;
  }
  return undefined;
}

function subjectProblem(raw: unknown): string | undefined {
  if (!isObject(raw)) return "make() must answer an object";
  if (!isObject(raw.provider)) return "provider is missing";
  const bad = requestProblem("signedIn", raw.signedIn) ?? requestProblem("signedOut", raw.signedOut);
  if (bad) return bad;
  const p = raw.person;
  if (!isObject(p)) return "person is missing";
  if (typeof p.id !== "string" || !z.uuid().safeParse(p.id).success) return "person.id must be a uuid";
  if (p.name !== undefined && typeof p.name !== "string") return "person.name must be text";
  if (p.role !== undefined && p.role !== "admin" && p.role !== "user") return 'person.role must be "admin" or "user"';
  if (p.workspace !== undefined && (typeof p.workspace !== "string" || !WORKSPACE_ID_RE.test(p.workspace))) return "person.workspace must be a workspace id";
  if (p.groups !== undefined && (!Array.isArray(p.groups) || p.groups.some((g) => typeof g !== "string"))) return "person.groups must be a list of text";
  const f = raw.finish;
  if (f !== undefined) {
    if (!isObject(f)) return "finish must be an object";
    const fr = requestProblem("finish.request", f.request);
    if (fr) return fr;
    if (!isObject(f.form)) return "finish.form must be an object";
    const entries = Object.entries(f.form);
    if (entries.length > MAX_FORM_FIELDS || entries.some(([, v]) => typeof v !== "string")) return "finish.form must have text values and at most 20 fields";
  }
  return undefined;
}

interface Def {
  name: string;
  run: (r: Run, s: IdentityProviderContractSubject) => Promise<void>;
}

const sortedCopy = (l: readonly string[]): string[] => [...l].sort(byText);

const DEFS: readonly Def[] = [
  {
    name: "has a resolve() function",
    run: async (r) => {
      if (!r.hasResolve()) throw r.fail("the provider has no resolve() function");
    },
  },
  {
    name: "answers a valid person for a signed-in request",
    run: async (r, s) => {
      await r.person(s.signedIn);
    },
  },
  {
    name: "answers the expected person",
    run: async (r, s) => {
      const got = await r.person(s.signedIn);
      const call = "resolve(signed-in request)";
      const want = s.person;
      if (got.id !== want.id.toLowerCase()) throw r.fail(`${call} answered id ${shown(got.id)}, expected ${shown(want.id.toLowerCase())}`);
      if (want.name !== undefined && got.name !== want.name.trim()) throw r.fail(`${call} answered another name than expected`);
      if (want.role !== undefined && got.role !== want.role) throw r.fail(`${call} answered role ${shown(got.role)}, expected ${shown(want.role)}`);
      if (want.workspace !== undefined && got.workspace !== want.workspace) {
        throw r.fail(`${call} answered workspace ${got.workspace === undefined ? "none" : shown(got.workspace)}, expected ${shown(want.workspace)}`);
      }
    },
  },
  {
    name: "answers the expected groups (optional)",
    run: async (r, s) => {
      const want = s.person.groups;
      if (want === undefined) return;
      const got = (await r.person(s.signedIn)).groups;
      const call = "resolve(signed-in request)";
      if (got === undefined) throw r.fail(`${call} answered no groups, expected ${shown(sortedCopy(want).join(", "))}`);
      const a = sortedCopy(got);
      const b = sortedCopy(want);
      if (a.length !== b.length || a.some((g, i) => g !== b[i])) {
        throw r.fail(`${call} answered groups ${shown(a.join(", "))}, expected ${shown(b.join(", "))}`);
      }
    },
  },
  {
    name: "answers the same person on the next request",
    run: async (r, s) => {
      const first = await r.person(s.signedIn);
      const second = await r.person(s.signedIn);
      if (first.id !== second.id) throw r.fail(`resolve(signed-in request) answered id ${shown(first.id)}, and id ${shown(second.id)} on the next request`);
    },
  },
  {
    name: "answers null when nobody is signed in",
    run: async (r, s) => {
      const v = await r.resolve("signed-out", s.signedOut);
      if (v === null) return;
      throw r.fail(`resolve(signed-out request) answered ${v === undefined ? "undefined" : "something"}, not null`);
    },
  },
  {
    name: "finish() is optional, and answers a same-site redirect (optional)",
    run: async (r, s) => {
      const kind = r.finishKind();
      if (kind === "none") return;
      if (kind === "bad") throw r.fail("the provider's finish must be a function");
      if (s.finish === undefined) return;
      const v = await r.finish(s.finish.request, s.finish.form);
      if (readIdentityRedirect(v, { sameSite: true }) === undefined) throw r.fail("finish(posted form) answered a redirect that is not valid");
    },
  },
];

/**
 * The contract cases for an identity provider. `make` builds a fresh subject for each case, when the case runs.
 * Give each case to your test runner, for example `for (const c of identityProviderContract(make)) it(c.name, () => c.run());`.
 * A broken rule rejects with ContractFailure. Throws TypeError at once for a bad argument.
 * Nothing is required of the provider beyond `resolve()`: `groups` and `workspace` are optional, as at sign-in. `finish()` is
 * optional too (#2055): when the provider has it, it must be a function, and with `subject.finish` it must answer a same-site redirect.
 */
export function identityProviderContract(make: Make, options?: IdentityProviderContractOptions): ContractCase[] {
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
