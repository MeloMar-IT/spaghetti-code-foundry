# More than one machine: design

**Status: draft for epic #1639. Nothing in this design is built.** Stories 2–6 start only after the measurement below
shows that one machine is too small. The owner may change any decision here before story 2.

## When to build it

One machine is a ceiling and a single point of failure, but it is simple. We build more only when it is measured to be
too small. A person makes the measurement; nothing in the Foundry makes it for them.

**Trigger (draft).** Over 14 days, on at least 5 days, runs waited **more than 30 minutes in total** for a free slot,
while the slots were full. "30 minutes" is the **sum of the waits of all runs on that day**, not elapsed time.

**Capacity** is the number of new runs the machine may start now: the lower of `concurrency` and any cap that the
machine itself sets (load, memory, disk, containers). A cap from the machine is a capacity limit. A usage limit, an
account wait or a budget is not: those are not fixed by a second machine.

**How to measure it, so two people get the same answer:**

1. Sample the queue every minute with `queue()` (`src/queue/scheduler.ts`). For each sample keep the number of running
   jobs, the capacity in force and, for each queued run, its hold reason.
2. A run waits for capacity in a sample when it is ready (no lock, no account, usage or budget hold, no person to
   answer, no dependency) and the running jobs fill the capacity in force. A hold reason of `none` alone is **not**
   proof: it also appears for a run that is about to start. Count the run only when the slots are full.
3. Leave out every minute held by a lock key, a code-area lock, a usage limit, a budget, an account or a person.
4. Count a capacity limit set by the machine (a cap that the governor set for load, memory or disk) as capacity. The
   governor history (`src/ops/governor-history.ts`, `belowMs`) gives the time below the configured number and the reason
   of each step down; use it to show which limit held, and not as the waiting time itself.
5. If raising `concurrency` would still fit the machine, raise it first. That is cheaper than a second machine.

## Decisions

| Question | Decision (draft) |
|---|---|
| What stays central | The server: settings, accounts, the credential store, the queue and scheduler, the watchers and every GitHub call, locks, run folders, the API and the UI. |
| What a worker holds | Only work that can be thrown away: the checkout, the step processes, its own repository mirrors, its own container service, and the credentials of the runs it holds now (in memory only). |
| How a run moves | The worker **pulls**. It calls the server over HTTPS when it has a free slot and gets a job with a **lease**. It never opens a port. |
| Who a worker is | An account of kind `worker` with a token, made by an admin. The permission rules let it use only the worker routes. Revoking it ends its leases. |
| Leases | One lease per run: worker id, an end time (60 s) and a lease number. The worker renews it every 15 s. A write with an old number is refused (409). |
| Locks | Lock keys stay in the server. Code-area locks are asked of the server for a step on a worker. Mirror locks stay local. |
| Secrets | They stay in the server's store. A worker gets only what a run needs, short-lived and per run. See "Secrets" for what is and is not enforced. |
| Run state | The worker sends results, logs and evidence to the server, which writes the run folder. A checkpoint after each step lets another worker continue. |
| A lost worker | The lease ends, the run is marked interrupted and queued again. Another worker restores the last checkpoint and runs the step that did not finish. |
| One machine | No `workers:` setting means no worker, no new process, port or service. |
| Kubernetes | A second backend of the container service, one Pod per run, with the same limits as a container today. |
| Standby | Active–passive, one data volume mounted by one machine at a time, with a fence for the old server. |

## What stays central

The server keeps everything that must have one answer:

- `config.yaml`, accounts and sessions, and the credential store (Keychain or `secrets.json`).
- `queue.json` and the one `Scheduler` (`src/queue/scheduler.ts`), the watchers (`src/queue`) and every GitHub call.
- The lock keys and the code-area locks.
- The run folders `runs/<id>/` with `run.json` and `evidence.jsonl`, and the run index.
- The API and the UI.

There is still one scheduler. We do not split the queue: two schedulers would need agreement on locks, limits and
budgets, and that is the hard part of a distributed system. A worker is a place to run steps, not a place to decide.

## What a worker holds

A worker holds only what can be lost without losing a run:

- the run's checkout (workspace) and its step processes (Claude, Codex, shell);
- its own repository mirrors (`tools/repo-mirror`);
- its own container service (`src/containers/service.ts`), so a worker with Docker runs run containers as today;
- the credentials of the runs it holds now, in memory or on a tmpfs only.

It has no copy of `config.yaml`, no credential store and no key to it.

## How a run moves

1. The worker has a free slot. It asks the server for a job (long poll, HTTPS, no inbound port).
2. The server's scheduler picks a run as today, takes its lock keys, makes a lease and answers with the job: the run
   id, the flow step list, the lease number and the credentials of this run.
3. The worker renews the lease every 15 s and sends step results, log lines and evidence events with the lease number.
4. After each step it uploads a **checkpoint** (see "Run state and evidence"). The server confirms it, and only then is
   the step done.
5. At the end the worker sends the result. The server writes `run.json`, drops the lease and frees the lock keys.

Rejected: the server pushing work over SSH (it needs a way in and secrets for every worker); a shared `queue.json` on a
network disk (file locks are not reliable there).

Every message names the run, the **step execution id** and the lease number. A step execution id is made by the server
when a step starts: it names the run, the subflow scope, the step and its **visit** (a flow can run a step again, as
`review → address_review → review` does) and its **attempt** (a new try of the same visit after a lost worker). A
transport retry of one message keeps the same id, so the server answers it the same way and changes nothing. A new
visit or a new attempt gets a new id, so a repeated review is never taken for the first one. The checkpoint key uses the
same id.

**Deadlines and retries.** Every call has a deadline, and a retry has a limit and a delay (the numbers are settings,
the defaults are drafts):

| Call | Deadline | Retries | When the budget is used up |
|---|---|---|---|
| Job request (long poll) | 30 s, the server answers at once when nothing is free | none; the worker asks again after a short delay | nothing: a worker with no job keeps asking |
| Lease renew | 5 s | 3, with backoff, all inside the renew interval | the worker stops taking new steps, finishes nothing new, and waits for the lease to end; the server ends the lease at 60 s |
| Step result or log batch | 15 s | 5, with backoff up to 60 s | the worker keeps the batch on its disk, stops the step, and the run is interrupted |
| Checkpoint upload | 120 s per upload (a slow link is allowed) | 5, with backoff up to 5 min | the step is not done; the run is interrupted and another worker runs the step again |
| Acknowledgement of a result | 15 s | 5 | the worker repeats the same message with the same id, which the server answers as before |

A step that is still running past its own time limit is stopped by the worker, and the run is interrupted; a hung upload
is cut at its deadline, so it cannot keep a lease that renews.

## Locks

Three kinds of lock exist today. Each has a rule for more than one machine.

| Lock | Today | With workers |
|---|---|---|
| Scheduler lock keys | In the scheduler's memory (`src/queue/scheduler.ts`) | Unchanged. The server holds them for the life of the lease. |
| Code-area locks | Files in `locks/` made by `tools/area-lock`, alive while `run.json` or the `.running` marker says running | For a step on a worker, the tool asks a worker route; the server keeps the lock with the lease. On one machine they stay files. |
| Run driver lock | `driver.lock` with pid, host and start time (`src/engine/run-driver.ts`); a lock from another host counts as running | Replaced by the lease for a run on a worker. A pid means nothing across machines. The server's own lock stays as it is. |
| Mirror lock | `tools/repo-mirror-lock.mjs`, pid based | Stays local: each worker has its own mirrors, so there is nothing to share. |

When a lease ends, the server frees the lock keys and code-area locks of that run. A late write from the old worker
carries an old lease number and is refused, so it cannot touch a lock a new worker holds.

## Secrets

Secrets stay in the server's store. A worker never gets the store or its key.

For each leased run the server sends the list a run container gets today (`runCredentials` in
`src/containers/credentials.ts`): one sign-in for each agent and provider, and a GitHub App token for that repository.
The worker keeps it in memory or on a tmpfs, never on its disk, and removes it when the lease ends.

**What the lease does not do.** `runCredentials` copies sign-ins and API keys that exist for longer than a lease. Ending
the lease and deleting the tmpfs cannot take back a copy. So for a stolen or partitioned worker the real lifetime of a
credential is the lifetime of the credential itself. The GitHub App token is the exception: it is made for the run and
ends within an hour. This design says so rather than claim more.

Story 2 must pick one of two ways, and say which:

- **Broker (preferred).** The worker never holds a provider key. Agent calls go through a server route that adds the
  key, and the server stops answering when the lease ends. This makes the lease the real limit. It costs a proxy for
  each agent and provider.
- **Plain copy.** Keep copying, and document that a worker is as trusted as the secrets of every run it may hold.
  Limit it with one worker pool for each trust level, and with provider keys that can be revoked and rotated.

Either way, revoking a worker account stops new leases at once, and the page for it in the UI says which credentials
must be rotated.

## Run state and evidence

The worker sends step results, logs and evidence events to the server, which writes `runs/<id>/` as today. So the hash
chain of `evidence.jsonl` has one writer, and the run index, the feed and the UI do not change.

**Checkpoints.** A run that continues on another worker needs more than the commits. The implement step of the issue
flow edits files and does not commit, so a bundle of new commits would lose its work. After each step the worker uploads
a checkpoint:

- a git bundle of new commits;
- a patch or archive of **uncommitted and untracked** files that the later steps need;
- the run artifacts the later steps read (plans, notes, results).

The upload is written to a temporary name and renamed on the server, and the server checks its size and hash. The
server marks the step done only after the checkpoint is durable. If the worker dies during the upload, the step is not
done and runs again on another worker. Two uploads of the same step leave one checkpoint.

## A lost worker

This meets the epic's first "Done when" line.

1. The worker stops renewing its lease (it crashed, lost the network or was removed).
2. After 60 s the server ends the lease, frees the locks and marks the run *interrupted*.
3. It queues a resume with the same lock key. Interrupted runs already continue after a server restart
   (`src/queue/interrupted-runs.ts`); this reuses that path.
4. Another worker leases the run, clones the repository, restores the last checkpoint and runs the step that did not
   finish.

A hung upload cannot keep a run alive: the renew runs on its own timer, so the upload's deadline (see "How a run moves")
ends the step, and the lease is not kept by renewals alone. A lost acknowledgement is answered with the same step
execution id, so the worker can repeat its message without a second result.

A worker that was only cut off may come back and keep working. Its next write has an old lease number and gets 409, as
`DRIVER_LOST` does today. It then stops and removes its checkout. A step that was running on it may have had side
effects (a push, a comment). Steps are written to be run again; the evidence shows the repeated step.

**Busy machine.** Everything ten times slower must not end a healthy lease. The 60 s end is a setting, the renew
interval is a quarter of it, and a renew that is late but arrives before the end still counts.

## One machine

This meets the epic's second "Done when" line.

With no `workers:` setting, which is the default:

- the server runs steps itself, as today;
- no new process, port or service starts;
- the worker routes answer 404;
- `driver.lock`, area-lock files and mirror locks work as now;
- an old data folder opens in a new version and the other way round, because the new run state is only written when a
  worker is used.

Switching a worker on is a setting. Switching it off sends the leased runs back to the queue.

## Threats

- A stolen worker token gives the credentials of the runs that worker leases, as far as "Secrets" says, and nothing
  more. It reads no other run and no settings.
- Leases are short, and a revoked worker gets no new job.
- All traffic is HTTPS. A worker never accepts a connection.
- A worker is trusted with the code and the secrets of the runs it holds. Use a separate pool for a repository that
  needs a stricter boundary.
- The full threat model goes into `docs/THREAT_MODEL.md` in story 2.

## Open questions

For the owner, before story 2:

- Claude and Codex subscription sign-ins may be tied to one machine. Should each worker sign in on its own?
- Broker or plain copy for provider keys (see "Secrets")?
- Which Kubernetes distributions must work?
- How much data may a standby failover lose?
- Is a git bundle plus an archive for each step enough, or are object stores needed?

## Done when of the epic

- [ ] Two workers take runs from one server, and a lost worker's runs continue on the other.
- [ ] A one-machine install works as it does today, with no new services.

Line 1 is met by stories 2 and 4 (a worker, and the checkpoints that let another worker continue), and tested by
story 5's lost-worker case. Line 2 is an acceptance criterion of every story. Both stay unchecked until those stories
are done.

## Stories after the measurement

These are drafts. Each is built and tested alone, in this order.

### 2. A worker process on another machine

DEPENDS_ON: none

A worker takes a leased run from the server and runs its steps. Includes the worker account, the worker routes with
their rules in `src/server/permissions.ts`, leases with numbers, locks over the lease, and the secrets choice.

Acceptance criteria:
- [ ] A worker with a token pulls a job, renews its lease and ends it; it opens no port.
- [ ] A write with an old lease number is refused with 409, and the worker stops.
- [ ] Code-area locks are kept by the server for a step on a worker and freed when the lease ends.
- [ ] Credentials of a run are kept in memory or tmpfs and removed at the end; the broker or plain-copy choice is built
  and documented, with revocation and network-partition cases tested (a revoked worker gets no job and no answer).
- [ ] A duplicate "step done" message with the same step execution id gives the same answer and changes nothing.
- [ ] A step run again by a repeated visit (`review → address_review → review`) gets a new id, and its result and
  checkpoint are kept separately from the first visit.
- [ ] A lost acknowledgement, a stalled upload past its deadline and an exhausted retry budget each end in the recovery
  named in "How a run moves", tested with a fake clock.
- [ ] With no `workers:` setting nothing changes and the worker routes answer 404.

### 3. Run containers on Kubernetes

DEPENDS_ON: 2

A second backend of the container service in `src/containers/service.ts`: one Pod for each run with the same limits (no
privilege, read-only root, all capabilities dropped, memory, CPU and pid limits). The current protocol is larger than
start, stop, status and logs: it has `exec`, `step`, `cancel`, `limits`, `image`, `github-start` and `github-stop`
(`src/containers/requests.ts`). This story maps every request, or replaces the protocol and names its callers.

Acceptance criteria:
- [ ] Every request of the protocol has a Kubernetes answer, or the replacement is documented with its callers changed.
- [ ] A step that was running when a worker was lost is found again or stopped, never left running twice.
- [ ] The GitHub isolation (`github-start`, `github-stop`) holds: a run's Pod has no other run's token.
- [ ] The worker's service account is limited to its namespace; the Pod limits equal those of a local container.
- [ ] A one-machine install without Kubernetes is unchanged.

### 4. Run state and evidence on the server

DEPENDS_ON: 2

Step results, logs, evidence and checkpoints go to the server, so another worker can continue a run.

Acceptance criteria:
- [ ] The server writes `runs/<id>/` and the evidence hash chain in one place; the run index and the UI are unchanged.
- [ ] A checkpoint holds new commits, uncommitted and untracked files and the run artifacts later steps need.
- [ ] A step is done only after its checkpoint is durable; a worker lost after the implement step loses no edits.
- [ ] An interrupted upload leaves the old checkpoint; a duplicate upload leaves one; a stalled upload is cut at its
  deadline and the step is not done.
- [ ] Checkpoints are keyed by step execution id, so a repeated visit keeps its own checkpoint.
- [ ] A full disk on the server fails the upload and keeps the old data (temporary file, then rename).
- [ ] On one machine no checkpoint is made.

### 5. Drain, patch and remove a worker

DEPENDS_ON: 2, 4

An admin marks a worker draining: it gets no new leases, its runs finish, and the server reports it drained, by the same
rule as `Scheduler.drain()` and `src/data/drain.ts`. A forced removal is a lost worker.

Acceptance criteria:
- [ ] A draining worker gets no job; the server says when it is drained.
- [ ] A forced removal continues its runs on another worker (the "A lost worker" steps), tested with two workers.
- [ ] A worker updated to a newer version is refused with a clear message if it is too old or too new for the server.
- [ ] The UI shows each worker, its state and its runs.
- [ ] A one-machine install is unchanged.

### 6. A standby server and a tested failover

DEPENDS_ON: 2, 4

Active–passive: the data folder is on a volume that one machine mounts at a time. The existing handover in
`src/data/install.ts` moves a data folder between two installs with different identities; it is **not** an election
between two servers of one identity. So this story adds a fence: before the standby serves, the old server is stopped
or cut off from the volume, and the owner of the volume changes in one step.

Acceptance criteria:
- [ ] The standby serves only after the fence; it keeps the install id, and `other-install.json` does not stop it.
- [ ] Driver locks of another host and worker leases are recovered; interrupted runs continue.
- [ ] A test brings the old server back after failover: it cannot write, and its runs are not run twice.
- [ ] The most data a failover may lose is stated (see the open questions) and tested.
- [ ] A one-machine install without a standby is unchanged.
