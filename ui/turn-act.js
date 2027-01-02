import { api } from "./api.js";
import { aiProps, h, modal, mount, showUnexpected, toast } from "./dom.js";

// The buttons and panels of Your turn that answer, approve, reject or retry an item. Every action is a normal
// comment on the issue (the server posts it); the panels only collect the text.

const SHOW = { questions: "Show questions", planner_questions: "Show questions", owner_action: "Show question", approve_plan: "Show plan", approve_split: "Show split", approval: "Show request" };
export const FILLER ="Go with the recommendation.";

/** The one button of a monitor item ("Approve", "Make a bug-fix change" or "Try again"); `onMonitor(call)` runs the call and reads the page again. */
export function monitorButtons(item, onMonitor) {
  const m = item.next.monitor;
  if (!m || m.act === "gap" || ((m.act === "approve" || m.act === "person") && m.noTarget)) return [];
  const story = m.act === "approve" || m.act === "person";
  const label = { approve: "Approve", person: "Make a bug-fix change" }[m.act] ?? "Try again";
  const press = (btn) => {
    btn.disabled = true;
    onMonitor(() => (story ? api.monitorStory(m.finding) : api.retryMonitor(m.finding)))
      .then(() => toast("Done — continuing"), (e) => { btn.disabled = false; toast(e.message, "error"); });
  };
  return [h("button", { class: "primary", onClick: (e) => press(e?.currentTarget ?? e?.target ?? {}) }, label)];
}

/** Buttons for an item with `acts`; `onAct(body)` posts and returns a promise. */
export function actButtons(item, onAct) {
  const kind = item.next.kind;
  const openDetail = async (title, build) => {
    let detail;
    try {
      detail = await api.turnDetail(item.key);
    } catch (e) {
      toast(e.message, "error");
      return;
    }
    modal(title, (close) => build(detail, close));
  };
  if (kind === "failed") {
    const retry = (btn) => {
      btn.disabled = true;
      onAct({ key: item.key, action: "retry" }).then(() => toast("Done — continuing"), (e) => { btn.disabled = false; toast(e.message, "error"); });
    };
    return [
      h("button", { class: "primary", onClick: (e) => retry(e?.currentTarget ?? e?.target ?? {}) }, "Retry"),
      h("button", { onClick: () => openDetail("Retry with a hint", (detail, close) => hintPanel({ ...item, stamp: detail.stamp }, { onAct, close })) }, "Retry with a hint…"),
    ];
  }
  if (kind === "stopped") {
    // A run a refused command stopped asks nothing: one button resumes it at the failing step.
    if (!(item.acts ?? []).includes("resume")) return [];
    const resume = (btn) => {
      btn.disabled = true;
      onAct({ key: item.key, action: "resume" }).then(() => toast("Done — continuing"), (e) => { btn.disabled = false; toast(e.message, "error"); });
    };
    return [h("button", { class: "primary", onClick: (e) => resume(e?.currentTarget ?? e?.target ?? {}) }, "Retry from the failing step")];
  }
  const label = SHOW[kind];
  return label ? [h("button", { class: "primary", onClick: () => openTurnItem(item, onAct) }, label)] : [];
}

/**
 * Opens the panel of an item that waits for the person (questions, or a plan or a request to approve) in a modal, as Your turn does.
 * `item`: { key, next: { kind } }; `onAct(body)` posts and returns a promise. False when the kind has no panel.
 */
export function openTurnItem(item, onAct) {
  const kind = item?.next?.kind;
  const label = SHOW[kind];
  if (!label || kind === "failed") return false;
  const questions = kind === "questions" || kind === "planner_questions" || kind === "owner_action";
  const build = (detail, close) => (questions ? questionsPanel : proposalPanel)(item, detail, { onAct, close });
  (async () => {
    let detail;
    try {
      detail = await api.turnDetail(item.key);
    } catch (e) {
      toast(e.message, "error");
      return;
    }
    modal(label, (close) => build(detail, close));
  })().catch(showUnexpected);
  return true;
}

/** The kinds `openTurnItem` opens a panel for. */
export const PANEL_KINDS = new Set(Object.keys(SHOW));

/** Posts `body`: the buttons are off meanwhile; on success the panel closes, on failure it stays open with the server's sentence. */
function submitter(buttons, onAct, close) {
  return async (body) => {
    for (const b of buttons) b.disabled = true;
    try {
      await onAct(body);
    } catch (e) {
      for (const b of buttons) b.disabled = false;
      toast(e.message, "error");
      return;
    }
    close();
    toast("Done — continuing");
  };
}

export function questionsPanel(item, detail, { onAct, close }) {
  const panel = h("div", { class: "turn-panel" });
  const questions = detail.questions ?? [];
  const show = () => {
    const buttons = [];
    const send = submitter(buttons, onAct, close);
    const mk = (props, label) => { const b = h("button", props, label); buttons.push(b); return b; };
    const actions = [];
    if ((detail.acts ?? []).includes("defaults")) actions.push(mk({ class: "primary", onClick: () => send({ key: item.key, action: "defaults", stamp: detail.stamp, digest: detail.digest }) }, "Accept all recommendations"));
    actions.push(mk({ onClick: form }, "Answer…"));
    mount(panel,
      questions.length
        ? questions.map((q) => h("div", { class: "turn-q", ...aiProps(`question ${q.n}`) },
            h("b", {}, `Q${q.n}. ${q.title}`),
            q.text ? h("div", { class: "turn-text" }, q.text) : null,
            q.recommendation ? h("div", {}, `Recommendation: ${q.recommendation}`) : null))
        : h("pre", { class: "turn-text", ...aiProps("questions") }, detail.text ?? ""),
      detail.change ? changeSection(item, detail, close) : null,
      h("div", { class: "row" }, ...actions, h("button", { onClick: () => close() }, "Close")));
  };
  const form = () => {
    const boxes = (questions.length ? questions : [{ title: "Your answer" }]).map((q) => ({
      q, box: h("textarea", { rows: 4, "aria-label": q.n === undefined ? "Your answer" : `Answer to Q${q.n}` }),
    }));
    const buttons = [];
    const send = submitter(buttons, onAct, close);
    const post = h("button", {
      class: "primary",
      onClick: () => {
        // Nothing is filled in for the user: every question needs its own answer (or a press on "Use recommendation").
        const answers = boxes.map(({ q, box }) => ({ n: q.n, text: String(box.value ?? "").trim() }));
        if (answers.some((a) => !a.text)) return toast(boxes.length > 1 ? "Answer every question" : "Write an answer", "error");
        send({ key: item.key, action: "answer", stamp: detail.stamp, digest: detail.digest, answers: answers.map((a) => (a.n === undefined ? { text: a.text } : a)) }).catch(showUnexpected);
      },
    }, "Post answers");
    const back = h("button", { onClick: show }, "Back");
    buttons.push(post, back);
    mount(panel,
      ...boxes.map(({ q, box }) => h("label", { class: "turn-q" },
        h("b", q.n === undefined ? {} : aiProps(`question ${q.n}`), q.n === undefined ? q.title : `Q${q.n}. ${q.title}`),
        q.recommendation ? h("div", { class: "muted", ...aiProps("recommendation") }, `Recommendation: ${q.recommendation}`) : null,
        box,
        // Only the owner can do an owner_action question: taking the recommendation cannot do it, so it is not offered.
        q.ownerAction ? h("div", { class: "muted" }, "Only you can do this: do it, then say so here. Going with the recommendation cannot do it.")
          : q.recommendation ? h("button", { class: "small", onClick: (e) => { e?.preventDefault?.(); box.value = FILLER; } }, "Use recommendation") : null)),
      h("div", { class: "row" }, post, back));
  };
  show();
  return panel;
}

/**
 * The repository change a question names: the commands, the repository and the branch, with "Run it". The first press
 * asks the server what the commands change; only the second press, on what is then shown, runs and pushes them.
 */
export function changeSection(item, detail, close) {
  const change = detail.change;
  const box = h("div", { class: "turn-q" });
  const commands = (list) => h("pre", { class: "turn-text", ...aiProps("commands") }, list.map((c) => `$ ${c}`).join("\n"));
  const head = [
    h("b", {}, "Repository change"),
    h("div", {}, `Repository: ${change.repo}`),
    h("div", {}, `Branch: ${change.branch ?? "(not named)"}`),
    commands(change.commands ?? []),
  ];
  const call = async (btn, extra) => {
    btn.disabled = true;
    try {
      return await api.turnChange({ key: item.key, stamp: detail.stamp, digest: detail.digest, ...extra });
    } catch (e) {
      btn.disabled = false;
      toast(e.message, "error");
      return undefined;
    }
  };
  const ask = () => {
    if (change.refused) return mount(box, ...head, h("div", { class: "muted" }, `The Foundry cannot run this: ${change.refused}. Do it yourself, then answer.`));
    if (!change.mine) return mount(box, ...head, h("div", { class: "muted" }, "Only the owner of this repository's watcher can run it here."));
    // Four-eyes (#1703): running the change is an approval; the server says why this account may not give it.
    if (detail.approveRefused) return mount(box, ...head, h("div", { class: "muted", "data-part": "approve-refused" }, `${detail.approveRefused} Run the commands yourself, then answer.`));
    const press = h("button", { onClick: async () => { const res = await call(press); if (res?.view) review(res.view); } }, "Run it…");
    mount(box, ...head, press);
  };
  const review = (view) => {
    const go = h("button", {
      class: "danger",
      onClick: async () => {
        const res = await call(go, { shown: view.shown });
        if (!res?.outcome) return;
        mount(box, h("div", {}, res.outcome.words), h("div", { class: "muted" }, res.outcome.recovery));
        if (res.outcome.result === "done") { close(); toast("Done — continuing"); }
      },
    }, "Run it");
    mount(box, h("b", {}, "Run this change?"),
      h("div", {}, `One commit is pushed to ${view.branch} of ${view.repo}. A push cannot be taken back here.`),
      commands(view.commands),
      h("div", {}, "Files they change:"),
      h("pre", { class: "turn-text" }, view.files.join("\n")),
      h("div", { class: "row" }, go, h("button", { onClick: ask }, "Back")));
  };
  ask();
  return box;
}

export function proposalPanel(item, detail, { onAct, close }) {
  const p = detail.proposal ?? { text: detail.text ?? "" };
  const notes = h("textarea", { rows: 3, placeholder: "Notes — optional for Approve; for Reject, what to change", "aria-label": "Notes" });
  const buttons = [];
  const send = submitter(buttons, onAct, close);
  const approve = h("button", { class: "primary", onClick: () => send({ key: item.key, action: "approve", stamp: detail.stamp, digest: detail.digest, text: String(notes.value ?? "").trim() }) }, "Approve");
  const reject = h("button", {
    class: "danger",
    onClick: () => {
      const text = String(notes.value ?? "").trim();
      if (!text) return toast("Say what to change", "error");
      send({ key: item.key, action: "reject", stamp: detail.stamp, digest: detail.digest, text }).catch(showUnexpected);
    },
  }, "Reject");
  const cancel = h("button", { onClick: () => close() }, "Cancel");
  // Four-eyes (#1703): no Approve for a change this account started; the reason is shown, Reject stays.
  const refused = detail.approveRefused;
  buttons.push(...(refused ? [] : [approve]), reject, cancel);
  const risk = p.risk === undefined ? null
    : h("div", { class: "turn-risk" }, p.split ? `Split risk: ${p.risk}/100` : `Risk: ${p.risk}/100${p.reason ? ` — ${p.reason}` : ""}`);
  return h("div", { class: "turn-panel" },
    risk,
    p.gate ? h("div", { class: "muted" }, `You decide: ${p.gate}`) : null,
    h("pre", { class: "turn-text" }, p.text ?? ""),
    notes,
    refused ? h("div", { class: "muted", "data-part": "approve-refused" }, refused) : null,
    h("div", { class: "row" }, refused ? null : approve, reject, cancel));
}

export function hintPanel(item, { onAct, close }) {
  const hint = h("textarea", { rows: 4, placeholder: "What should it try differently?", "aria-label": "Hint" });
  const buttons = [];
  const send = submitter(buttons, onAct, close);
  const retry = h("button", {
    class: "primary",
    onClick: () => {
      const text = String(hint.value ?? "").trim();
      if (!text) return toast("Write the hint", "error");
      send({ key: item.key, action: "retry_hint", text, ...(item.stamp === undefined ? {} : { stamp: item.stamp }) }).catch(showUnexpected);
    },
  }, "Retry");
  const cancel = h("button", { onClick: () => close() }, "Cancel");
  buttons.push(retry, cancel);
  return h("div", { class: "turn-panel" }, hint, h("div", { class: "row" }, retry, cancel));
}
