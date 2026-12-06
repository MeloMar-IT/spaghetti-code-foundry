---
name: reliability-checklist
description: "Failure cases for risky changes: timeouts, retries, restarts, reruns, full disk, load, mixed versions. Use for engine, queue or state work; not docs."
metadata:
  budget-planner-chars: "160"
  budget-coder-tokens: "1200"
  budget-reviewer-tokens: "600"
---

# Reliability checklist

## When this applies

- Use it when the change touches work that can fail halfway: the engine, a queue or scheduler, stored state, locks, migrations, deployment, health checks, or calls to something outside the process.
- Do not use it for documentation, renames or changes with no runtime effect.

## The checklist

Go through every item for every change, before you write the code and again when you are done.

- **Timeout**: what happens when a call, probe or child process does not answer? Is there a limit that fits a slow but healthy system, and is the work stopped when it passes?
- **Retry**: is one failed attempt enough to give a verdict? Retry only what is safe to repeat, with a limit and a delay.
- **Restart halfway**: if the process dies between any two writes, what does the next start find? Keep a record until its effect is confirmed.
- **Second run (idempotency)**: run the same step twice. Does it send, create, charge or delete again?
- **Partial failure**: some items or one of two systems fail. Is what succeeded kept, what failed reported, and nothing silently dropped?
- **Full disk**: a write fails or stops halfway. Write to a temporary file and rename; never destroy the old data first.
- **Busy machine**: everything is ten times slower. Do timeouts, locks and "is it still alive" checks still tell the truth?
- **Old and new version side by side**: can the old code read what the new code writes, and the new code what the old wrote? Think of an upgrade and a rollback.
- **Real chain test**: does at least one test drive the real chain, not only injected fakes?

## Tests

- Add a test for each item that applies: make the failure happen (kill between writes, fail a write, delay an answer, run twice) and assert what is left behind.
- Drive the real chain at least once: the real file system, process or wiring. A test with only injected fakes proves the fakes.

## Say what you did

- In your summary name each item as covered (by which code or test) or not relevant (and why).
