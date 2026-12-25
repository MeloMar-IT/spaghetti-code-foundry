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
  /** `tools/call` answers this text (it may look like an attack: it is only ever data). */
  answerText?: string;
  /** A POST answers with this HTTP status (default 200). */
  status?: number;
  /** Each answer of a batch says its own request id in its text (`answer <id>`), so the answers differ. */
  numbered?: boolean;
  /** A batch is answered in the reverse order of its requests. */
  reverse?: boolean;
  /** `tools/call` answers with a JSON-RPC `error` (`rpc`) or a tool result with `isError` (`tool`), with HTTP 200. */
  failWith?: "rpc" | "tool";
  /** A POST sends the status line and half of its answer, then drops the connection. */
  cutOff?: boolean;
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
      let message: unknown = { jsonrpc: "2.0", id: null, result: {} };
      try {
        const json: unknown = JSON.parse(body);
        const text = o.answerText ?? (o.bigBytes ? "x".repeat(o.bigBytes) : o.echoAuth ? `auth=${auth}` : "done");
        // one answer for each request of a batch, in order
        const answer = (m: unknown): Record<string, unknown> => {
          const id = typeof m === "object" && m !== null && "id" in m ? m.id : null;
          const isCall = typeof m === "object" && m !== null && "method" in m && m.method === "tools/call";
          const said = o.numbered ? `answer ${String(id)}` : text;
          if (isCall && o.failWith === "rpc") return { jsonrpc: "2.0", id, error: { code: -32000, message: "upstream refused" } };
          if (isCall && o.failWith === "tool") return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: said }], isError: true } };
          return { jsonrpc: "2.0", id, result: isCall ? { content: [{ type: "text", text: said }] } : {} };
        };
        if (Array.isArray(json)) {
          const all = json.map(answer);
          message = o.reverse ? all.reverse() : all;
        } else message = answer(json);
      } catch {
        // not JSON: the empty result stays
      }
      const text = JSON.stringify(message);
      if (o.cutOff && req.method === "POST") {
        // promise more bytes than are sent, then drop the connection
        res.writeHead(200, { ...headers, "content-length": Buffer.byteLength(text) + 100 });
        res.write(text.slice(0, Math.ceil(text.length / 2)), () => res.destroy());
        return;
      }
      res.writeHead(o.status ?? 200, headers);
      res.end(text);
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
