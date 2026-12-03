# Reliability review checks

Answer each item for this change or plan:

- **Timeout**: does every wait have a limit that a slow but healthy system can meet?
- **Retry**: can one failed attempt give a wrong verdict? Are retries bounded and safe to repeat?
- **Restart halfway**: does a stop between any two writes lose or repeat anything?
- **Second run (idempotency)**: is a second run of the same step harmless?
- **Partial failure**: is what failed reported and what succeeded kept?
- **Full disk**: can a failed or half write destroy data or leave half a file?
- **Busy machine**: do timeouts, locks and liveness checks hold when all is slow?
- **Old and new version side by side**: can each version read what the other wrote?
- **Real chain test**: does a test drive the real chain, not only injected fakes?

Write a "Reliability checklist:" section with one line for each of the nine items, before any closing lines such as SEVERITY and VERDICT:

`<item>: covered by <test, code or plan step, file:line>` or `<item>: not relevant because <reason>`

An item with neither answer, or covered only by fakes, is a problem: report it as [medium], or [high] when data can be lost.
