import { randomBytes, randomInt } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, realpathSync, rmSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { join, posix } from "node:path";
import { MOUNTS } from "../containers/args.js";
import type { ConnectorRelaySpec, StepContainer } from "../containers/run-steps.js";

/**
 * The server's side of the connector relay of a run container (#2126). The relay in the container (tools/containers/connector-relay.mjs)
 * writes each MCP call of the agent as a file into the results folder, which the container writes. This bridge reads the file, checks it,
 * and passes the call to the session's broker route on this computer: the grant check, the secret and the audit lines are the broker's, the
 * same as outside a container. The answer goes back as a file in the requests folder, which the container can only read.
 *
 * Everything the container wrote is untrusted: a file is read only when it is a plain file below the pinned folder, up to a size limit,
 * and each field is checked. The broker's token and route address stay in this process (the `routes` map); the container never sees them.
 */

export const BRIDGE_POLL_MS = 50;
/** The most a call may take, from the moment the bridge sees its file (the relay waits longer, so the bridge answers first). */
export const BRIDGE_CALL_MS = 6 * 60_000;
export const MAX_INFLIGHT = 8;
export const MAX_WAITING = 16;
/** The ids one session remembers; after that, new calls are answered 429 and nothing is forwarded. */
export const MAX_IDS = 4096;
export const MAX_LIST = 256;
export const MAX_PER_POLL = 16;
/** Answers on disk that the relay has not acknowledged yet; more than that are not written. */
const MAX_ANSWERS_ON_DISK = 64;
export const MAX_BODY_BYTES = 4 * 1024 * 1024;
export const MAX_ANSWER_BYTES = 32 * 1024 * 1024;
const MAX_REQUEST_FILE_BYTES = 6 * 1024 * 1024;
const CLOSE_WAIT_MS = 5000;
export const RELAY_REQUEST_HEADERS = ["content-type", "accept", "mcp-session-id", "mcp-protocol-version"] as const;
export const RELAY_RESPONSE_HEADERS = ["content-type", "mcp-session-id", "cache-control"] as const;
const FILE_RE = /^([0-9a-f]{16})\.(json|done)$/;
const HEADER_VALUE_RE = /^[\x20-\x7e]{0,1024}$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export interface ContainerBridge {
  /** Goes into the step request. */
  readonly relay: ConnectorRelaySpec;
  /** Connector id -> the address the agent uses inside the container. */
  readonly urls: ReadonlyMap<string, string>;
  /** Where the session's MCP config goes: on the server, and as the container sees it. */
  readonly configFile: { readonly host: string; readonly container: string };
  /** Stops the bridge, cuts the calls still running (the broker records them as failed), waits for them, and removes both folders. Never throws. */
  close(): Promise<void>;
}

interface Answer {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

interface Parsed {
  connector: string;
  method: "POST" | "DELETE";
  headers: Record<string, string>;
  body: Buffer;
}

const fixed = (status: number, text: string): Answer => ({ status, headers: { "content-type": "text/plain" }, body: Buffer.from(text) });

interface Call {
  id: string;
  req: Parsed;
  ended: boolean;
  running: boolean;
  up?: http.ClientRequest;
  timer?: NodeJS.Timeout;
  settle(a: Answer): void;
  done: Promise<void>;
}

type Read = { text: string } | { skip: "gone" | "unsafe" | "big" };

/** A plain file of the pinned folder: not a link, not too big, and its real path is the expected one. */
function readBelow(realDir: string, dir: string, name: string, max: number): Read {
  const file = join(dir, name);
  let st;
  try {
    st = lstatSync(file);
  } catch (e) {
    return { skip: (e as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : "unsafe" };
  }
  if (!st.isFile() || st.isSymbolicLink()) return { skip: "unsafe" };
  if (st.size > max) return { skip: "big" };
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return { skip: "unsafe" };
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.ino !== st.ino || fst.dev !== st.dev || fst.size > max) return { skip: "unsafe" };
    // Node has no openat: a folder swapped for a link shows as a real path that is not the expected one
    if (realpathSync(file) !== join(realDir, name)) return { skip: "unsafe" };
    const buf = Buffer.alloc(fst.size);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, got);
      if (n <= 0) break;
      got += n;
    }
    return { text: buf.subarray(0, got).toString("utf8") };
  } catch {
    return { skip: "unsafe" };
  } finally {
    closeSync(fd);
  }
}

/** Removes one file (a link is removed, not followed; a folder of that name stays). Never throws. */
function removeFile(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // not a file: it is ignored
  }
}

/**
 * Removes one file of the folder the container writes, only while that folder is still the pinned one and the name is a plain file.
 * Node has no unlinkat, so the removal is by path: the checks just before it narrow the window in which the folder could be swapped,
 * but do not close it (see the open point in the change notes). Never throws.
 */
function removeIn(dir: string, pinned: string, name: string): void {
  try {
    const d = lstatSync(dir);
    if (d.isSymbolicLink() || !d.isDirectory() || `${d.dev}:${d.ino}` !== pinned) return;
    // a link is removed as a link (rm does not follow it); a folder is never removed here
    const f = lstatSync(join(dir, name));
    if (f.isDirectory()) return;
    rmSync(join(dir, name), { force: true });
  } catch {
    // gone already, or not a plain file: nothing to remove
  }
}

/** Checks the request file of the relay. An answer is returned for a request that is not valid. */
export function checkRequest(text: string, id: string, routes: ReadonlyMap<string, string>): Parsed | Answer {
  let r: unknown;
  try {
    r = JSON.parse(text);
  } catch {
    return fixed(400, "the call is not valid");
  }
  if (typeof r !== "object" || r === null || Array.isArray(r)) return fixed(400, "the call is not valid");
  const o = r as Record<string, unknown>;
  const keys = Object.keys(o).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (keys.join(",") !== "body,connector,headers,id,method,v" || o.v !== 1 || o.id !== id) return fixed(400, "the call is not valid");
  if (typeof o.connector !== "string" || !routes.has(o.connector)) return fixed(404, "unknown connector");
  if (o.method !== "POST" && o.method !== "DELETE") return fixed(400, "the call is not valid");
  const h = o.headers;
  if (typeof h !== "object" || h === null || Array.isArray(h)) return fixed(400, "the call is not valid");
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    if (!(RELAY_REQUEST_HEADERS as readonly string[]).includes(k) || typeof v !== "string" || !HEADER_VALUE_RE.test(v)) return fixed(400, "the call is not valid");
    headers[k] = v;
  }
  if (typeof o.body !== "string" || !BASE64_RE.test(o.body)) return fixed(400, "the call is not valid");
  const body = Buffer.from(o.body, "base64");
  if (body.length > MAX_BODY_BYTES) return fixed(413, "the body is too large");
  return { connector: o.connector, method: o.method, headers, body };
}

export function openContainerBridge(o: {
  container: Pick<StepContainer, "requestsDir" | "resultsDir">;
  /** The broker route address of each connector: held here, never given to the container. */
  routes: ReadonlyMap<string, string>;
  log: (m: string) => void;
  /** Only tests set these. */
  pollMs?: number;
  callTimeoutMs?: number;
  port?: number;
}): ContainerBridge {
  const dir = randomBytes(16).toString("hex");
  const name = `connector-${dir}`;
  const reqDir = join(o.container.requestsDir, name);
  const resDir = join(o.container.resultsDir, name);
  const pollMs = o.pollMs ?? BRIDGE_POLL_MS;
  const callMs = o.callTimeoutMs ?? BRIDGE_CALL_MS;
  const relay: ConnectorRelaySpec = {
    dir,
    port: o.port ?? randomInt(20_000, 60_000),
    path: randomBytes(16).toString("base64url"),
    connectors: [...o.routes.keys()],
  };
  mkdirSync(reqDir, { mode: 0o700 });
  const pin = lstatSync(reqDir);
  const pinnedReq = `${pin.dev}:${pin.ino}`;
  const realReq = realpathSync(reqDir);
  const realResults = realpathSync(o.container.resultsDir);

  let closed = false;
  let broken = false;
  let pollTimer: NodeJS.Timeout | undefined;
  // the results folder is the container's: pinned when first seen
  let pinnedRes: string | undefined;
  const seen = new Set<string>();
  const answers = new Set<string>();
  // calls the relay has let go of (its `.done`): never forwarded, and their answers are never written (#2126 review)
  const cancelled = new Set<string>();
  const active = new Set<Call>();
  const queue: Call[] = [];
  let running = 0;

  const breakSession = (why: string): void => {
    if (broken) return;
    broken = true;
    o.log(`connectors: the relay folder of the run container ${why}; its calls are refused`);
  };

  const writeAnswer = async (id: string, a: Answer): Promise<void> => {
    if (closed || cancelled.has(id)) return;
    if (answers.size >= MAX_ANSWERS_ON_DISK) return;
    answers.add(id);
    const file = join(reqDir, `${id}.json`);
    const tmp = `${file}.tmp`;
    const headers: Record<string, string> = {};
    for (const k of RELAY_RESPONSE_HEADERS) {
      const v = a.headers[k];
      if (v !== undefined && HEADER_VALUE_RE.test(v)) headers[k] = v;
    }
    try {
      await writeFile(tmp, JSON.stringify({ v: 1, id, status: a.status, headers, body: a.body.toString("base64") }), { mode: 0o600, flag: "wx" });
      await rename(tmp, file);
    } catch {
      answers.delete(id);
      await rm(tmp, { force: true }).catch(() => undefined);
      o.log("connectors: an answer for the run container could not be written");
    }
  };

  const pump = (): void => {
    while (running < MAX_INFLIGHT && queue.length > 0) {
      const next = queue.shift();
      if (next && !next.ended) start(next);
    }
  };

  const start = (c: Call): void => {
    const url = o.routes.get(c.req.connector);
    if (!url) return c.settle(fixed(404, "unknown connector"));
    c.running = true;
    running++;
    const headers: Record<string, string> = { ...c.req.headers, "content-length": String(c.req.body.length) };
    let up: http.ClientRequest;
    try {
      up = http.request(url, { method: c.req.method, headers }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          if (c.ended) return;
          size += chunk.length;
          if (size > MAX_ANSWER_BYTES) {
            // the broker sees a cut-off answer and records the call as failed
            chunks.length = 0;
            up.destroy();
            c.settle(fixed(502, "the connector's answer is too large for the run container"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", () => c.settle(fixed(502, "connector unreachable")));
        res.on("close", () => {
          if (c.ended) return;
          if (!res.complete) return c.settle(fixed(502, "connector unreachable"));
          const out: Record<string, string> = {};
          for (const k of RELAY_RESPONSE_HEADERS) {
            const v = res.headers[k];
            if (typeof v === "string") out[k] = v;
          }
          c.settle({ status: res.statusCode ?? 502, headers: out, body: Buffer.concat(chunks) });
        });
      });
    } catch {
      return c.settle(fixed(502, "connector unreachable"));
    }
    c.up = up;
    up.on("error", () => c.settle(fixed(502, "connector unreachable")));
    up.end(c.req.body);
  };

  /** Starts one call: it gets a slot, waits for one, or is refused at once when too many wait. The deadline counts from here. */
  const submit = (id: string, req: Parsed): void => {
    let resolveDone!: () => void;
    const c: Call = {
      id,
      req,
      ended: false,
      running: false,
      done: new Promise<void>((r) => (resolveDone = r)),
      settle(a) {
        if (c.ended) return;
        c.ended = true;
        clearTimeout(c.timer);
        if (c.running) running--;
        c.running = false;
        const at = queue.indexOf(c);
        if (at >= 0) queue.splice(at, 1);
        c.up?.destroy();
        void writeAnswer(id, a).finally(() => {
          active.delete(c);
          resolveDone();
          pump();
        });
      },
    };
    active.add(c);
    c.timer = setTimeout(() => c.settle(fixed(504, "no answer in time")), callMs);
    if (running < MAX_INFLIGHT) start(c);
    else if (queue.length < MAX_WAITING) queue.push(c);
    else c.settle(fixed(503, "too many calls at once"));
  };

  const refuse = (id: string, a: Answer): void => {
    void writeAnswer(id, a);
  };

  const poll = (): void => {
    if (closed || broken) return;
    // our own folder: the same folder as when it was made
    try {
      const st = lstatSync(reqDir);
      if (st.isSymbolicLink() || !st.isDirectory() || `${st.dev}:${st.ino}` !== pinnedReq || realpathSync(reqDir) !== realReq) return breakSession("of the server was replaced");
    } catch {
      return breakSession("of the server could not be looked at");
    }
    let st;
    try {
      st = lstatSync(resDir);
    } catch (e) {
      // not made yet (the relay is still starting); once pinned, a missing folder is a change
      if ((e as NodeJS.ErrnoException).code === "ENOENT" && pinnedRes === undefined) return;
      return breakSession("is gone");
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return breakSession("is not a plain folder");
    const id = `${st.dev}:${st.ino}`;
    if (pinnedRes === undefined) pinnedRes = id;
    else if (pinnedRes !== id) return breakSession("was replaced");
    let realRes: string;
    try {
      realRes = realpathSync(resDir);
    } catch {
      return breakSession("could not be looked at");
    }
    if (realRes !== join(realResults, name)) return breakSession("leads somewhere else");
    const names: string[] = [];
    try {
      const d = opendirSync(resDir);
      try {
        for (let e = d.readSync(); e !== null && names.length < MAX_LIST; e = d.readSync()) names.push(e.name);
      } finally {
        d.closeSync();
      }
    } catch {
      return;
    }
    const files = names.flatMap((n) => {
      const m = FILE_RE.exec(n);
      return m ? [{ file: n, id: m[1]!, kind: m[2]! }] : [];
    });
    for (const f of files.filter((x) => x.kind === "done")) {
      // the relay has let go of this call (it left, or it read the answer): a call still running is cut, and one not yet forwarded is never forwarded
      if (cancelled.size < MAX_IDS) cancelled.add(f.id);
      for (const c of active) if (c.id === f.id) c.settle(fixed(499, "the call was cancelled by the relay"));
      removeIn(resDir, id, f.file);
      if (answers.delete(f.id)) removeFile(join(reqDir, `${f.id}.json`));
    }
    let handled = 0;
    for (const f of files.filter((x) => x.kind === "json")) {
      if (handled >= MAX_PER_POLL) break;
      handled++;
      if (cancelled.has(f.id)) {
        removeIn(resDir, id, f.file);
        continue;
      }
      if (seen.has(f.id)) {
        // the same id again: never forwarded twice
        removeIn(resDir, id, f.file);
        continue;
      }
      if (seen.size >= MAX_IDS) {
        removeIn(resDir, id, f.file);
        refuse(f.id, fixed(429, "too many calls in this step"));
        continue;
      }
      const read = readBelow(realRes, resDir, f.file, MAX_REQUEST_FILE_BYTES);
      if ("skip" in read) {
        if (read.skip === "gone") continue;
        // a link, a file that is not plain, or one that is too big: removed, not answered
        seen.add(f.id);
        removeIn(resDir, id, f.file);
        continue;
      }
      seen.add(f.id);
      removeIn(resDir, id, f.file);
      const checked = checkRequest(read.text, f.id, o.routes);
      if ("status" in checked) refuse(f.id, checked);
      else submit(f.id, checked);
    }
  };

  const loop = (): void => {
    pollTimer = undefined;
    if (closed) return;
    try {
      poll();
    } catch {
      o.log("connectors: the relay folder of the run container could not be read");
    }
    if (!closed) pollTimer = setTimeout(loop, pollMs);
  };
  pollTimer = setTimeout(loop, pollMs);

  return {
    relay,
    urls: new Map([...o.routes.keys()].map((id) => [id, `http://127.0.0.1:${relay.port}/${relay.path}/${id}`])),
    configFile: { host: join(reqDir, "claude.json"), container: posix.join(MOUNTS.requests.target, name, "claude.json") },
    async close() {
      if (closed) return;
      closed = true;
      clearTimeout(pollTimer);
      try {
        for (const c of [...active]) c.settle(fixed(503, "the step ended"));
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([Promise.allSettled([...active].map((c) => c.done)), new Promise<void>((r) => (timer = setTimeout(r, CLOSE_WAIT_MS)))]);
        clearTimeout(timer);
      } catch {
        // the folders are removed below anyway
      }
      try {
        rmSync(reqDir, { recursive: true, force: true });
        // the container's folder only while it is still the one that was pinned: a link is never followed
        const st = lstatSync(resDir, { throwIfNoEntry: false });
        if (st && !broken && !st.isSymbolicLink() && st.isDirectory() && `${st.dev}:${st.ino}` === (pinnedRes ?? `${st.dev}:${st.ino}`)) rmSync(resDir, { recursive: true, force: true });
        else if (st?.isSymbolicLink()) rmSync(resDir, { force: true });
      } catch {
        o.log("connectors: the relay folders of the run container could not be removed");
      }
    },
  };
}
