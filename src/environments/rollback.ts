import { z } from "zod";
import { githubNameOf } from "../auth/repo-url.js";
import { DeployRefused, type DeployAsk, type DeployService, type DeployView } from "./deploy.js";
import { readRepos } from "./deploy-store.js";
import { NEWER_DEPLOY, NOT_GITHUB } from "./deploy-text.js";
import { latestOf } from "./watch.js";
import { ended, openProposal, rollbackViews, updateEntry, type Proposal, type RollbackView, type Watch } from "./watch-store.js";

/**
 * The approval of a rollback proposal (#1793), by a person: `startRollback` deploys the proposal's earlier commit through the
 * environment's own workflow (DeployService.start, so the same checks, the same audit line and the same follower), and
 * `dismissRollback` ends the proposal. Nothing here runs without a person's request. Every text is a fixed sentence.
 */

const Body = z.strictObject({ deploymentId: z.uuid() });

const BAD_BODY = 'the body is { "deploymentId": the id of the earlier deploy the proposal names }';
const CLAIMED = "this rollback is being started now";
const UNREADABLE = "the rollback proposals could not be read or written; see the server log";
const noProposal = (env: string): string => `${env} has no rollback proposal for this deploy`;

function bodyOf(body: unknown): string {
  const r = Body.safeParse(body);
  if (!r.success) throw new DeployRefused(400, BAD_BODY);
  return r.data.deploymentId;
}

/** What a change of the proposal does: `write` is saved (also with a `refuse`, which is then answered), else nothing is written. */
interface Outcome {
  write?: Proposal;
  refuse?: DeployRefused;
}

/** Changes the open proposal of an environment under the lock. A read or write failure is a 503; a refusal is thrown after the write. */
function change(githubRepo: string, env: string, fn: (p: Proposal | undefined, w: Watch | undefined) => Outcome): Proposal | undefined {
  let out: Outcome = {};
  try {
    updateEntry(githubRepo, env, (e) => {
      out = fn(openProposal(e?.watch), e?.watch);
      return e?.watch && out.write ? { ...e, watch: { ...e.watch, proposal: out.write } } : "skip";
    });
  } catch {
    throw new DeployRefused(503, UNREADABLE);
  }
  if (out.refuse) throw out.refuse;
  return out.write;
}

/** Puts the proposal back (open, no claim), or ends it, when the rollback was not started. Never throws. */
function release(githubRepo: string, env: string, id: string, end: "newer-deploy" | undefined, log?: (m: string) => void): void {
  try {
    updateEntry(githubRepo, env, (e) => {
      const p = e?.watch?.proposal;
      if (!e?.watch || !p || p.id !== id || p.state !== "open") return "skip";
      const { claim: _claim, ...open } = p;
      return { ...e, watch: { ...e.watch, proposal: end ? ended(p, end, new Date().toISOString()) : open } };
    });
  } catch {
    log?.("rollback: the claim of a proposal could not be released; the next check releases it");
  }
}

/**
 * Approves a proposal: claims it, checks that its deploy is still the environment's latest, deploys the earlier commit and ends the
 * proposal as rolled back. The freshness is checked again under the lock that reserves the environment (DeployAsk.latestId).
 * Throws DeployRefused (400 bad body, 409 no proposal, claimed or a newer deploy, 503 unreadable), and what DeployService.start throws.
 */
export async function startRollback(
  service: DeployService,
  a: Pick<DeployAsk, "rec" | "entry" | "env" | "by"> & { body: unknown },
  log?: (m: string) => void,
): Promise<DeployView> {
  const deploymentId = bodyOf(a.body);
  const githubRepo = a.rec.method === "local" ? undefined : githubNameOf(a.rec.url);
  if (!githubRepo) throw new DeployRefused(409, NOT_GITHUB);
  const env = a.env;
  const now = (): string => new Date().toISOString();
  const claimed = change(githubRepo, env, (p) => {
    if (!p || p.to.deployId !== deploymentId) return { refuse: new DeployRefused(409, noProposal(env)) };
    if (p.claim) return { refuse: new DeployRefused(409, CLAIMED) };
    let latest: string | undefined;
    try {
      latest = latestOf(readRepos(), githubRepo, env)?.id;
    } catch {
      return { refuse: new DeployRefused(503, UNREADABLE) };
    }
    // a newer deploy exists: the proposal is over, and nothing is sent
    if (latest !== p.from.deployId) return { write: ended(p, "newer-deploy", now()), refuse: new DeployRefused(409, NEWER_DEPLOY) };
    return { write: { ...p, claim: { by: a.by.slice(0, 100), at: now() } } };
  });
  if (!claimed) throw new DeployRefused(503, UNREADABLE);
  let view: DeployView;
  try {
    view = await service.start({
      rec: a.rec, entry: a.entry, env, by: a.by, body: { ref: claimed.to.commit },
      note: `rollback from commit ${claimed.from.commit}, proposal ${claimed.id}`,
      latestId: claimed.from.deployId,
      rollbackOf: { deployId: claimed.from.deployId },
    });
  } catch (e) {
    release(githubRepo, env, claimed.id, e instanceof DeployRefused && e.message === NEWER_DEPLOY ? "newer-deploy" : undefined, log);
    throw e;
  }
  try {
    updateEntry(githubRepo, env, (e) => {
      const p = e?.watch?.proposal;
      if (!e?.watch || !p || p.id !== claimed.id) return "skip";
      return { ...e, watch: { ...e.watch, proposal: ended(p, "rolled-back", now(), a.by.slice(0, 100)) } };
    });
  } catch {
    log?.("rollback: the proposal could not be marked as rolled back; the next check ends it");
  }
  return view;
}

/** Dismisses an open, unclaimed proposal. Answers the proposals that are left. Throws DeployRefused (400, 409, 503). */
export function dismissRollback(githubRepo: string, env: string, body: unknown, by: string): RollbackView[] {
  const deploymentId = bodyOf(body);
  change(githubRepo, env, (p) => {
    if (!p || p.to.deployId !== deploymentId) return { refuse: new DeployRefused(409, noProposal(env)) };
    if (p.claim) return { refuse: new DeployRefused(409, CLAIMED) };
    return { write: ended(p, "dismissed", new Date().toISOString(), by.slice(0, 100)) };
  });
  return rollbackViews(githubRepo) ?? [];
}
