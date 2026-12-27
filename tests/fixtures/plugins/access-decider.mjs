// An access decider (#1710) whose answer a test sets through globalThis.__scfAccessDecision: an answer, or a function that gets
// the question (deny when it is not set).
export const version = "1.0.0";
export function register(api) {
  api.accessDecider({
    decide: (question, signal) => {
      const answer = globalThis.__scfAccessDecision ?? { decision: "deny" };
      return typeof answer === "function" ? answer(question, signal) : answer;
    },
  });
}
