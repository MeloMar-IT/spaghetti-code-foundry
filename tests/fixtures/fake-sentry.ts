import { createHmac } from "node:crypto";

/**
 * A fake Sentry (#1801): builds webhook bodies in the shape of Sentry's integration webhooks and signs them like Sentry does
 * (`Sentry-Hook-Signature` = hex HMAC-SHA256 of the raw body with the client secret), and posts them to the Foundry. No network call
 * leaves the machine. Every address and value here is a placeholder.
 */

export const FAKE_SENTRY_PROJECT = "web-shop";
export const FAKE_SENTRY_ORG = "acme-org";

export interface IssueOverrides {
  action?: string;
  issue?: Record<string, unknown>;
}

/** The body of an `issue` webhook. `over.issue` is merged over the default issue (a key set to undefined is left out). */
export function sentryIssuePayload(over: IssueOverrides = {}): Record<string, unknown> {
  const issue: Record<string, unknown> = {
    id: "4501234567",
    shortId: "WEB-SHOP-1A",
    title: "TypeError: cannot read properties of undefined",
    culprit: "app/cart.js in addItem",
    permalink: "https://example.invalid/organizations/acme-org/issues/4501234567/",
    level: "error",
    status: "unresolved",
    project: { id: "77", name: "Web Shop", slug: FAKE_SENTRY_PROJECT },
    metadata: { type: "TypeError", value: "cannot read properties of undefined", filename: "app/cart.js", function: "addItem" },
    firstSeen: "2026-12-01T10:00:00.000Z",
    lastSeen: "2026-12-01T10:05:00.000Z",
    ...over.issue,
  };
  for (const k of Object.keys(issue)) if (issue[k] === undefined) delete issue[k];
  return { action: over.action ?? "created", installation: { uuid: "00000000-0000-4000-8000-000000000001" }, data: { issue }, actor: { type: "application", id: "sentry", name: "Sentry" } };
}

/** The body of an `installation` webhook: it has `data.installation` and no `data.issue`. */
export function installationPayload(): Record<string, unknown> {
  return {
    action: "created",
    installation: { uuid: "00000000-0000-4000-8000-000000000001" },
    data: { installation: { status: "installed", organization: { slug: FAKE_SENTRY_ORG }, uuid: "00000000-0000-4000-8000-000000000001" } },
    actor: { type: "user", id: 1, name: "An Admin" },
  };
}

/** The headers Sentry sends: the resource, a timestamp, the signature and a request id. */
export function sentryHeaders(secret: string, body: string | Buffer, resource = "issue"): Record<string, string> {
  return {
    "content-type": "application/json",
    "sentry-hook-resource": resource,
    "sentry-hook-timestamp": "1798800000",
    "sentry-hook-signature": createHmac("sha256", secret).update(body).digest("hex"),
    "request-id": "00000000-0000-4000-8000-0000000000aa",
  };
}

/** A Sentry that posts to a Foundry at `base`, signing with `secret`. `send` answers the status and the text of the Foundry's answer. */
export function fakeSentry(o: { base: string; secret: string }) {
  return {
    async send(repo: string, payload: unknown, opts: { resource?: string; headers?: Record<string, string>; raw?: string } = {}): Promise<{ status: number; text: string }> {
      const body = opts.raw ?? JSON.stringify(payload);
      const headers = { ...sentryHeaders(o.secret, body, opts.resource ?? "issue"), ...opts.headers };
      for (const k of Object.keys(headers)) if (headers[k] === "") delete headers[k];
      const r = await fetch(`${o.base}/api/product-signals/${repo}`, { method: "POST", headers, body });
      return { status: r.status, text: await r.text() };
    },
  };
}
