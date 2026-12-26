import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A stand-in for a documentation site, on 127.0.0.1, with the pages the `docs-site` plugin has to handle: a normal page, errors,
 * a redirect, a page cut off, a compressed one, a page that echoes the token it was sent, and one that never ends.
 * Every request is recorded, so a test can prove that a refused address made none.
 */
export interface SeenDocsRequest {
  url: string;
  headers: Record<string, string | string[] | undefined>;
}

export interface FakeDocs {
  /** `http://127.0.0.1:<port>/docs/` */
  url: string;
  port: number;
  seen: SeenDocsRequest[];
  /** The next request that arrives (an already seen one does not count). */
  nextRequest(): Promise<SeenDocsRequest>;
  /** Resolves when the client closed a response before the server finished it. */
  aborted: Promise<void>;
  close(): Promise<void>;
}

export const FACT = "The answer is 42";

export async function startFakeDocsServer(o: { stallSearch?: boolean } = {}): Promise<FakeDocs> {
  const seen: SeenDocsRequest[] = [];
  const waiting: ((r: SeenDocsRequest) => void)[] = [];
  let markAborted: () => void = () => undefined;
  const aborted = new Promise<void>((resolve) => {
    markAborted = resolve;
  });
  const sockets = new Set<import("node:net").Socket>();
  const server = http.createServer((req, res) => {
    const record: SeenDocsRequest = { url: req.url ?? "", headers: { ...req.headers } };
    seen.push(record);
    waiting.splice(0).forEach((w) => w(record));
    let ownCut = false; // the `cut` page drops its own connection: that is not the client giving up
    res.on("close", () => {
      if (!res.writableFinished && !ownCut) markAborted();
    });
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = u.pathname.startsWith("/docs/") ? u.pathname.slice("/docs/".length) : undefined;
    const send = (status: number, type: string, body: string, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { "content-type": type, "content-length": Buffer.byteLength(body), ...headers });
      res.end(body);
    };
    const auth = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
    switch (path) {
      case "fact.html":
        return send(200, "text/html; charset=utf-8", `<!doctype html><html><head><style>.x{}</style><script>var hidden = "SCRIPT-TEXT";</script></head><body><!-- COMMENT-TEXT --><h1>Facts</h1><p>${FACT}</p></body></html>`);
      case "plain.txt":
        return send(200, "text/plain", "plain text page");
      case "error":
        return send(500, "text/plain", "broken");
      case "image.png":
        return send(200, "image/png", "not text");
      case "moved":
        return send(302, "text/plain", "", { location: "fact.html" });
      case "cut":
        res.writeHead(200, { "content-type": "text/plain", "content-length": 100 });
        // drop the connection once the first half is written, not after a fixed wait
        return void res.write("half of the page", () => {
          ownCut = true;
          res.destroy();
        });
      case "gzip":
        return send(200, "text/plain", "pretend compressed", { "content-encoding": "gzip" });
      case "big":
        return send(200, "text/plain", "x".repeat(Number.parseInt(u.searchParams.get("n") ?? "10", 10)));
      case "echo":
        return send(200, "text/plain", `token raw ${auth} json ${JSON.stringify(auth).slice(1, -1)} url ${encodeURIComponent(auth)}`);
      case "hang":
        res.writeHead(500, { "content-type": "text/plain" });
        return void res.write("partial");
      case "search":
        if (o.stallSearch) return; // never answers: the client has to give up
        return send(200, "text/plain", `results for ${u.searchParams.get("q") ?? ""}: ${FACT}`);
      default:
        return send(404, "text/plain", "not found");
    }
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/docs/`,
    port,
    seen,
    nextRequest: () => new Promise<SeenDocsRequest>((resolve) => waiting.push(resolve)),
    aborted,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const s of sockets) s.destroy();
      }),
  };
}
