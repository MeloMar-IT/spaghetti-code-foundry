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

// ---- the issues API (#2038): an injected `fetch`, no network and no server ----

/** One issue as the issues API lists it (the shape of the webhook's `data.issue`). `over` is merged over the default. */
export function sentryIssue(over: Record<string, unknown> = {}): Record<string, unknown> {
  const body = sentryIssuePayload({ issue: over }) as { data: { issue: Record<string, unknown> } };
  return body.data.issue;
}

export interface FakeSentryCall {
  url: string;
  authorization: string | undefined;
  redirect: string | undefined;
  signal: AbortSignal | undefined;
}

/**
 * A fake issues API. It answers 401 for a wrong token and 404 for an unknown organization or project, filters by the `firstSeen`
 * range of the query (`>=`, and `<=` when given), sorts newest first, and pages with Sentry's `Link` header (`pageSize` issues a page).
 * `issues` may be changed between calls. `hang`: a call that never answers until its signal aborts. `status`: every call answers it.
 */
export function fakeSentryApi(o: {
  token: string;
  issues: Record<string, unknown>[];
  pageSize?: number;
  organization?: string;
  project?: string;
  status?: number;
  hang?: boolean;
  /** Changes the headers of an answer; gets the number of the call (from 1). */
  tweak?: (n: number, headers: Record<string, string>) => void;
}) {
  const calls: FakeSentryCall[] = [];
  const size = o.pageSize ?? 100;
  const time = (s: string | undefined): number | undefined => (s === undefined ? undefined : Date.parse(s.endsWith("Z") ? s : `${s}Z`));
  const fetchFn = (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({ url: url.href, authorization: headers.get("authorization") ?? undefined, redirect: init?.redirect, signal: init?.signal ?? undefined });
    if (o.hang) {
      return new Promise<Response>((_, reject) => {
        const stop = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (init?.signal?.aborted) stop();
        else init?.signal?.addEventListener("abort", stop, { once: true });
      });
    }
    if (o.status !== undefined) return Promise.resolve(new Response("[]", { status: o.status }));
    if (headers.get("authorization") !== `Bearer ${o.token}`) return Promise.resolve(new Response("{}", { status: 401 }));
    const want = `/api/0/projects/${o.organization ?? FAKE_SENTRY_ORG}/${o.project ?? FAKE_SENTRY_PROJECT}/issues/`;
    if (url.pathname !== want) return Promise.resolve(new Response("{}", { status: 404 }));
    const query = url.searchParams.get("query") ?? "";
    const from = time(/firstSeen:>=(\S+)/.exec(query)?.[1]);
    const to = time(/firstSeen:<=(\S+)/.exec(query)?.[1]);
    const all = o.issues
      .filter((i) => {
        const at = Date.parse(String(i.firstSeen));
        return (from === undefined || at >= from) && (to === undefined || at <= to);
      })
      .sort((a, b) => Date.parse(String(b.firstSeen)) - Date.parse(String(a.firstSeen)));
    const offset = Number.parseInt(url.searchParams.get("cursor") ?? "0", 10);
    const page = all.slice(offset, offset + size);
    const more = offset + size < all.length;
    const nextUrl = new URL(url.href);
    nextUrl.searchParams.set("cursor", String(offset + size));
    const out: Record<string, string> = {
      "content-type": "application/json",
      link: `<${url.href}>; rel="previous"; results="false"; cursor="0", <${nextUrl.href}>; rel="next"; results="${more}"; cursor="${offset + size}"`,
    };
    o.tweak?.(calls.length, out);
    return Promise.resolve(new Response(JSON.stringify(page), { status: 200, headers: out }));
  };
  return { fetch: fetchFn, calls };
}
