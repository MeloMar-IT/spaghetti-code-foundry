import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A stand-in for an http MCP server. It records every request and answers `tools/call` with the authorization header it saw,
 * so a test can prove what the broker added. Binds 127.0.0.1 on a free port and resolves once it is listening.
 */
export interface SeenRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface FakeMcpOptions {
  /** `tools/call` answers `auth=<authorization header>` in its text. */
  echoAuth?: boolean;
  /** The answer's `cache-control` header holds the authorization header. */
  echoHeader?: boolean;
  /** A POST never gets an answer. */
  stall?: boolean;
  /** A GET gets an event stream that stays open. */
  stream?: boolean;
  /** A POST answers this many bytes of text. */
  bigBytes?: number;
}

export interface FakeMcp {
  url: string;
  port: number;
  seen: SeenRequest[];
  /** Resolves when a request was cut off by the client before the server finished it. */
  aborted: Promise<void>;
  close(): Promise<void>;
}

export async function startFakeMcpServer(o: FakeMcpOptions = {}): Promise<FakeMcp> {
  const seen: SeenRequest[] = [];
  let markAborted: () => void = () => undefined;
  const aborted = new Promise<void>((resolve) => {
    markAborted = resolve;
  });
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: { ...req.headers }, body });
      res.on("close", () => {
        if (!res.writableFinished) markAborted();
      });
      if (o.stall && req.method === "POST") return;
      if (req.method === "GET" && o.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: hello\n\n");
        return;
      }
      const auth = String(req.headers.authorization ?? "");
      const headers: Record<string, string> = { "content-type": "application/json", "mcp-session-id": "s1" };
      if (o.echoHeader) headers["cache-control"] = auth;
      let message: { jsonrpc: string; id: unknown; result: unknown } = { jsonrpc: "2.0", id: null, result: {} };
      try {
        const json: unknown = JSON.parse(body);
        const first = Array.isArray(json) ? json[0] : json;
        const id = typeof first === "object" && first !== null && "id" in first ? first.id : null;
        const isCall = typeof first === "object" && first !== null && "method" in first && first.method === "tools/call";
        const text = o.bigBytes ? "x".repeat(o.bigBytes) : o.echoAuth ? `auth=${auth}` : "done";
        message = { jsonrpc: "2.0", id, result: isCall ? { content: [{ type: "text", text }] } : {} };
      } catch {
        // not JSON: the empty result stays
      }
      res.writeHead(200, headers);
      res.end(JSON.stringify(message));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => resolve());
    server.listen(0, "127.0.0.1");
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    port,
    seen,
    aborted,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
