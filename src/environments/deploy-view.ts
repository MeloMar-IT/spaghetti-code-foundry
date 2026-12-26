import type { DeployRecord } from "./deploy-store.js";

/** What a deploy request or a read answers with (#1790): the refusal with its HTTP status, and the stored deploy as the API shows it. */

export type DeployState = "starting" | "queued" | "running" | "succeeded" | "failed" | "unknown";

export class DeployRefused extends Error {
  constructor(
    readonly status: 400 | 409 | 502 | 503,
    message: string,
  ) {
    super(message);
  }
}

export interface DeployView {
  environment: string;
  state: DeployState;
  ref: string;
  commit: string;
  startedAt: string;
  url?: string;
  reason?: string;
  checkedAt?: string;
}

export const view = (r: DeployRecord): DeployView => ({
  environment: r.environment,
  state: r.state,
  ref: r.ref,
  commit: r.commit,
  startedAt: r.startedAt,
  ...(r.url ? { url: r.url } : {}),
  ...(r.reason ? { reason: r.reason } : {}),
  ...(r.checkedAt ? { checkedAt: r.checkedAt } : {}),
});
