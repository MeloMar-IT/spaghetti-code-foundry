import type { OutsideGate, OutsideGateAnswer, OutsideGateRequest } from "../../src/plugins/outside-gates.js";

/** A fake outside gate for tests. It records every request in `calls`. */
export interface FakeOutsideGate extends OutsideGate {
  calls: OutsideGateRequest[];
  /** What the next answers are; the last one repeats. */
  answers: OutsideGateAnswer[];
}

/**
 * With `answers`, it answers them in order (the last one repeats). Without, it decides by `request.issue`:
 * 1 passed, 2 refused ("scan found 2 problems"), anything else pending.
 */
export function fakeOutsideGate(o: { name?: string; answers?: OutsideGateAnswer[] } = {}): FakeOutsideGate {
  const calls: OutsideGateRequest[] = [];
  const answers = o.answers ?? [];
  const fake: FakeOutsideGate = {
    name: o.name ?? "fake",
    calls,
    answers,
    ask(request: Readonly<OutsideGateRequest>): OutsideGateAnswer {
      calls.push({ ...request });
      if (answers.length) return answers[Math.min(calls.length, answers.length) - 1]!;
      if (request.issue === 1) return { state: "passed" };
      if (request.issue === 2) return { state: "refused", reason: "scan found 2 problems" };
      return { state: "pending", reason: "scan is running" };
    },
  };
  return fake;
}
