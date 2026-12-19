// A stub of GitHub's GraphQL API on 127.0.0.1 for the real `gh` (#1591). `gh` reaches it as a plain HTTP proxy. It answers only
// what `gh issue edit --add-label/--remove-label` asks; everything else is recorded as unknown, and every HTTPS tunnel is
// refused and recorded, so nothing leaves this computer.
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Socket } from "node:net";

export interface GithubStub {
  url: string;
  /** From now on a request gets no answer. */
  stall(): void;
  /** From now on requests are answered again. */
  answer(): void;
  /** The requests that got no answer; `closed` once the caller dropped the connection. */
  held(): readonly { closed: boolean }[];
  /** The label names of the add and remove mutations that were answered. */
  added(): readonly string[];
  removed(): readonly string[];
  unknown(): readonly string[];
  tunnels(): readonly string[];
  close(): Promise<void>;
}

/** The label names of a mutation's `variables.input.labelIds`; the ids of this stub are `L_<name>`. */
function mutatedLabels(body: unknown): string[] {
  const ids = (body as { variables?: { input?: { labelIds?: unknown } } } | null)?.variables?.input?.labelIds;
  return Array.isArray(ids) ? ids.map((id) => String(id).slice(2)) : [];
}

export async function startGithubStub(o: { labels: readonly string[]; issue: number }): Promise<GithubStub> {
  let stalled = false;
  const held: { closed: boolean; res: ServerResponse }[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  const unknown: string[] = [];
  const tunnels: string[] = [];
  const url = `http://github.localhost/acme/app/issues/${o.issue}`;

  const answerTo = (text: string): unknown => {
    let body: { query?: unknown };
    try {
      body = JSON.parse(text) as { query?: unknown };
    } catch {
      body = {};
    }
    const query = typeof body?.query === "string" ? body.query : "";
    for (const [field, into] of [["addLabelsToLabelable", added], ["removeLabelsFromLabelable", removed]] as const) {
      if (query.includes(field)) {
        into.push(...mutatedLabels(body));
        return { data: { [field]: {} } };
      }
    }
    if (query.includes("issueOrPullRequest") || query.includes("issue(number")) {
      const issue = { __typename: "Issue", id: `I_${o.issue}`, number: o.issue, title: "t", body: "", url, state: "OPEN", labels: { nodes: [], totalCount: 0 } };
      return { data: { repository: { hasIssuesEnabled: true, issue } } };
    }
    if (query.includes("labels(first")) {
      return { data: { repository: { labels: { nodes: o.labels.map((name) => ({ id: `L_${name}`, name })), pageInfo: { hasNextPage: false } } } } };
    }
    unknown.push(text.slice(0, 300));
    return { errors: [{ message: "unknown to the stub" }] };
  };

  const server = createServer((req, res) => {
    // A proxy request has the whole address in `url`.
    const path = new URL(req.url ?? "/", "http://stub.invalid").pathname;
    if (stalled) {
      const entry = { closed: false, res };
      held.push(entry);
      res.on("close", () => (entry.closed = true));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("error", () => {}); // a caller that goes away is not a problem of the stub
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (req.method !== "POST" || !path.endsWith("/graphql")) {
        unknown.push(`${req.method} ${path}`.slice(0, 300));
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answerTo(Buffer.concat(chunks).toString("utf8"))));
    });
  });
  server.on("connect", (req, socket: Socket) => {
    tunnels.push(req.url ?? "");
    socket.on("error", () => {});
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n", () => socket.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    stall: () => void (stalled = true),
    answer: () => void (stalled = false),
    held: () => held,
    added: () => added,
    removed: () => removed,
    unknown: () => unknown,
    tunnels: () => tunnels,
    close: async () => {
      for (const h of held) h.res.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
