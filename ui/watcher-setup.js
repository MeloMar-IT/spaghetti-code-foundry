import { h } from "./dom.js";
import { f } from "./watcher-options.js";

/**
 * Quick setup of a new issues watcher: three questions and three presets (#1305). Plain data and small functions.
 * Each choice names the same variables for its question; `undefined` means "back to the flow's default".
 */
export const SETUP_QUESTIONS = [
  {
    id: "risk",
    label: "How much should a person check before the Foundry builds?",
    help: "A person approves a plan when its risk is above the limit.",
    choices: [
      { id: "careful", label: "A person approves most plans", settings: { vars: { risk_threshold: "40", revise_above_risk: "40", auto_split_max_risk: "25", review_twice_above_risk: "60" } } },
      { id: "normal", label: "A person approves risky plans", settings: { vars: { risk_threshold: undefined, revise_above_risk: undefined, auto_split_max_risk: undefined, review_twice_above_risk: undefined } } },
      { id: "fast", label: "A person approves only the riskiest plans", settings: { vars: { risk_threshold: "90", revise_above_risk: "90", auto_split_max_risk: "75", review_twice_above_risk: undefined } } },
    ],
  },
  {
    id: "tests",
    label: "Where do the tests run?",
    help: "The tests always run on this computer.",
    choices: [
      { id: "quick", label: "Quick tests in each change, all tests before the merge", settings: { vars: { quick_test_cmd: undefined, agent_quick_tests: undefined } } },
      { id: "all", label: "All tests in each change", settings: { vars: { quick_test_cmd: "off", agent_quick_tests: "no" } } },
    ],
  },
  {
    id: "changes",
    label: "How many changes may run at once?",
    help: "The server's own limit still counts.",
    choices: [
      { id: "one", label: "One at a time", settings: { max_per_tick: 1, one_at_a_time: true } },
      { id: "some", label: "Several, one new per check", settings: { max_per_tick: 1, one_at_a_time: false } },
      { id: "many", label: "Several, up to 3 new per check", settings: { max_per_tick: 3, one_at_a_time: false } },
    ],
  },
];

export const SETUP_PRESETS = [
  { id: "careful", label: "Careful", help: "A person checks most plans. All tests in each change. One change at a time.", answers: { risk: "careful", tests: "all", changes: "one" } },
  { id: "normal", label: "Normal", help: "The default settings.", answers: { risk: "normal", tests: "quick", changes: "some" } },
  { id: "fast", label: "Fast", help: "A person checks only the riskiest plans. Up to 3 new changes per check.", answers: { risk: "fast", tests: "quick", changes: "many" } },
];

export const DEFAULT_PRESET = "normal";

const choiceOf = (question, answers) => question.choices.find((c) => c.id === answers?.[question.id])
  ?? question.choices.find((c) => c.id === SETUP_PRESETS.find((p) => p.id === DEFAULT_PRESET).answers[question.id]);

/** The form values for the answers: { max_per_tick, one_at_a_time, vars } (a var that is `undefined` goes back to the default). */
export function setupSettings(answers) {
  const out = { max_per_tick: 1, one_at_a_time: false, vars: {} };
  for (const q of SETUP_QUESTIONS) {
    const s = choiceOf(q, answers).settings;
    if (s.max_per_tick !== undefined) out.max_per_tick = s.max_per_tick;
    if (s.one_at_a_time !== undefined) out.one_at_a_time = s.one_at_a_time;
    Object.assign(out.vars, s.vars ?? {});
  }
  return out;
}

/** The id of the preset these answers are, or null. */
export function presetOf(answers) {
  const p = SETUP_PRESETS.find((x) => SETUP_QUESTIONS.every((q) => x.answers[q.id] === answers?.[q.id]));
  return p ? p.id : null;
}

/** The Quick setup part. `onChange(answers)` runs after each change of an answer. */
export function quickSetup({ answers, onChange }) {
  const now = { ...answers };
  const selects = {};
  const sync = () => {
    for (const q of SETUP_QUESTIONS) selects[q.id].value = now[q.id];
    const on = presetOf(now);
    buttons.forEach((b, i) => b.setAttribute("aria-pressed", String(SETUP_PRESETS[i].id === on)));
  };
  const buttons = SETUP_PRESETS.map((p) => h("button", { type: "button", class: "chip", "aria-pressed": "false", onClick: () => {
    Object.assign(now, p.answers);
    sync();
    onChange({ ...now });
  } }, p.label, h("small", { class: "muted" }, ` ${p.help}`)));
  const fields = SETUP_QUESTIONS.map((q) => {
    selects[q.id] = h("select", { name: `setup_${q.id}`, onChange: () => {
      now[q.id] = selects[q.id].value;
      sync();
      onChange({ ...now });
    } }, q.choices.map((c) => h("option", { value: c.id }, c.label)));
    return f(q.label, selects[q.id], q.help);
  });
  sync();
  const el = h("div", { class: "stack" }, h("strong", {}, "Quick setup"), h("div", { class: "chips" }, buttons), ...fields);
  return { el, answers: () => ({ ...now }) };
}
