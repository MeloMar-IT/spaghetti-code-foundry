import net, { isIP } from "node:net";
import tls from "node:tls";

/**
 * A small LDAP v3 client (#1708) on node:net and node:tls, with no dependency. It does what a sign-in needs: StartTLS, a simple
 * bind, a search with one equality filter, and unbind. Messages are BER with single-byte tags and definite lengths. Every error
 * has a fixed text: nothing the directory says, and no password, ever goes into one. TLS is always on and the certificate is
 * always checked.
 */

export const MAX_MESSAGE = 256 * 1024;
export const MAX_SEARCH = 1024 * 1024;
export const MAX_ENTRIES = 2;
const MAX_QUEUE = 64;

const LOST = "the directory connection was lost";
const BAD = "the directory sent an answer that is not valid";
const TOO_BIG = "the directory sent more than the limit allows";
const ABORTED = "the call to the directory was cancelled or timed out";
const REFUSED = "the directory refused the request";

export class LdapError extends Error {
  constructor(message) {
    super(message);
    this.name = "LdapError";
  }
}

// ---- BER ----

function lengthBytes(n) {
  if (n < 0x80) return Buffer.from([n]);
  if (n <= 0xff) return Buffer.from([0x81, n]);
  if (n <= 0xffff) return Buffer.from([0x82, n >> 8, n & 0xff]);
  if (n <= 0xffffff) return Buffer.from([0x83, n >> 16, (n >> 8) & 0xff, n & 0xff]);
  return Buffer.from([0x84, Math.trunc(n / 0x1000000) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
}

/** One BER element: the tag, the length and the content (a Buffer, or a list of Buffers that are joined). */
export function berEncode(tag, content) {
  const body = Array.isArray(content) ? Buffer.concat(content) : content;
  return Buffer.concat([Buffer.from([tag]), lengthBytes(body.length), body]);
}

/**
 * Reads the element at `offset`: { tag, start, end } (the content is buf[start..end)), or undefined when the buffer does not hold
 * all of it yet. Throws LdapError for a tag of more than one byte, an indefinite or over-long length, or a length over the limit.
 */
export function berRead(buf, offset) {
  if (buf.length - offset < 2) return undefined;
  const tag = buf[offset];
  if ((tag & 0x1f) === 0x1f) throw new LdapError(BAD);
  let len = buf[offset + 1];
  let p = offset + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4) throw new LdapError(BAD);
    if (buf.length - p < n) return undefined;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[p + i];
    p += n;
  }
  if (len > MAX_MESSAGE) throw new LdapError(TOO_BIG);
  if (buf.length - p < len) return undefined;
  return { tag, start: p, end: p + len };
}

const TAG_SEQ = 0x30;
const TAG_INT = 0x02;
const TAG_ENUM = 0x0a;
const TAG_OCTET = 0x04;

const int = (tag, n) => {
  const bytes = [];
  let v = n;
  do {
    bytes.unshift(v & 0xff);
    v = Math.trunc(v / 256);
  } while (v > 0 || (bytes[0] & 0x80) !== 0);
  return berEncode(tag, Buffer.from(bytes));
};
const octets = (v) => berEncode(TAG_OCTET, Buffer.isBuffer(v) ? v : Buffer.from(v, "utf8"));
const message = (id, op) => berEncode(TAG_SEQ, [int(TAG_INT, id), op]);

export const bindRequest = (id, dn, password) =>
  message(id, berEncode(0x60, [int(TAG_INT, 3), octets(dn), berEncode(0x80, Buffer.from(password, "utf8"))]));

export const startTlsRequest = (id) => message(id, berEncode(0x77, berEncode(0x80, Buffer.from("1.3.6.1.4.1.1466.20037", "ascii"))));

export const unbindRequest = (id) => message(id, Buffer.from([0x42, 0x00]));

/** A search below `base` (whole subtree) for entries whose `attribute` equals `value`, as a BER equality filter (no filter text). */
export const searchRequest = (id, base, attribute, value, attributes) =>
  message(
    id,
    berEncode(0x63, [
      octets(base),
      int(TAG_ENUM, 2), // wholeSubtree
      int(TAG_ENUM, 0), // neverDerefAliases
      int(TAG_INT, MAX_ENTRIES), // sizeLimit
      int(TAG_INT, 10), // timeLimit
      Buffer.from([0x01, 0x01, 0x00]), // typesOnly FALSE
      berEncode(0xa3, [octets(attribute), octets(value)]),
      berEncode(TAG_SEQ, attributes.map((a) => octets(a))),
    ]),
  );

function children(buf, start, end) {
  const out = [];
  const view = buf.subarray(0, end);
  let o = start;
  while (o < end) {
    const el = berRead(view, o);
    if (!el) throw new LdapError(BAD);
    out.push(el);
    o = el.end;
  }
  return out;
}

function readInt(buf, el) {
  const n = el.end - el.start;
  if (n < 1 || n > 4) throw new LdapError(BAD);
  let v = buf[el.start] & 0x80 ? -1 : 0;
  for (let i = el.start; i < el.end; i++) v = v * 256 + buf[i];
  return v;
}

/** Splits one LDAPMessage: { id, tag, content, size }. */
function parseMessage(buf, el) {
  if (el.tag !== TAG_SEQ) throw new LdapError(BAD);
  const [idEl, op] = children(buf, el.start, el.end);
  if (!idEl || !op || idEl.tag !== TAG_INT) throw new LdapError(BAD);
  return { id: readInt(buf, idEl), tag: op.tag, content: Buffer.from(buf.subarray(op.start, op.end)), size: el.end };
}

function resultCode(m) {
  const [code] = children(m.content, 0, m.content.length);
  if (!code || code.tag !== TAG_ENUM) throw new LdapError(BAD);
  return readInt(m.content, code);
}

function parseEntry(m) {
  const [dnEl, attrsEl] = children(m.content, 0, m.content.length);
  if (!dnEl || !attrsEl || dnEl.tag !== TAG_OCTET || attrsEl.tag !== TAG_SEQ) throw new LdapError(BAD);
  const attrs = new Map();
  for (const a of children(m.content, attrsEl.start, attrsEl.end)) {
    const [nameEl, setEl] = children(m.content, a.start, a.end);
    if (!nameEl || !setEl || nameEl.tag !== TAG_OCTET || setEl.tag !== 0x31) throw new LdapError(BAD);
    const name = m.content.toString("utf8", nameEl.start, nameEl.end).toLowerCase();
    const values = children(m.content, setEl.start, setEl.end).map((v) => Buffer.from(m.content.subarray(v.start, v.end)));
    attrs.set(name, [...(attrs.get(name) ?? []), ...values]);
  }
  return { dn: m.content.toString("utf8", dnEl.start, dnEl.end), attrs };
}

// ---- reading messages from a socket ----

class Reader {
  constructor(socket, signal) {
    this.socket = socket;
    this.signal = signal;
    this.buf = Buffer.alloc(0);
    this.queue = [];
    this.waiter = undefined;
    this.failure = undefined;
    this.onData = (d) => this.#data(d);
    this.onEnd = () => this.fail(new LdapError(LOST));
    this.onAbort = () => this.fail(new LdapError(ABORTED));
    socket.on("data", this.onData);
    socket.on("error", this.onEnd);
    socket.on("close", this.onEnd);
    if (signal.aborted) this.onAbort();
    else signal.addEventListener("abort", this.onAbort, { once: true });
  }

  #data(chunk) {
    if (this.failure) return;
    this.buf = this.buf.length > 0 ? Buffer.concat([this.buf, chunk]) : chunk;
    try {
      for (;;) {
        const el = berRead(this.buf, 0);
        if (!el) break;
        this.queue.push(parseMessage(this.buf, el));
        if (this.queue.length > MAX_QUEUE) throw new LdapError(TOO_BIG);
        this.buf = this.buf.subarray(el.end);
      }
    } catch (e) {
      this.fail(e instanceof LdapError ? e : new LdapError(BAD));
      return;
    }
    this.#deliver();
  }

  #deliver() {
    if (this.waiter && this.queue.length > 0) {
      const w = this.waiter;
      this.waiter = undefined;
      w.resolve(this.queue.shift());
    }
  }

  /** What arrived after the message that was read: bytes of a partial message plus whole messages not read yet. */
  get leftover() {
    return this.buf.length + this.queue.length;
  }

  fail(error) {
    if (this.failure) return;
    this.failure = error;
    this.queue = [];
    this.socket.destroy();
    const w = this.waiter;
    this.waiter = undefined;
    w?.reject(error);
  }

  next() {
    if (this.failure) return Promise.reject(this.failure);
    if (this.waiter) return Promise.reject(new LdapError(BAD));
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
      this.#deliver();
    });
  }

  detach() {
    this.socket.off("data", this.onData);
    this.socket.off("error", this.onEnd);
    this.socket.off("close", this.onEnd);
    this.signal.removeEventListener("abort", this.onAbort);
  }
}

/** Resolves when `event` fires; rejects (and destroys the socket) on an error, a close or the signal. */
function waitFor(socket, event, signal) {
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      socket.off(event, onOk);
      socket.off("error", onLost);
      socket.off("close", onLost);
      signal.removeEventListener("abort", onAbort);
      if (error) {
        socket.destroy();
        reject(error);
      } else resolve();
    };
    const onOk = () => finish();
    const onLost = () => finish(new LdapError(LOST));
    const onAbort = () => finish(new LdapError(ABORTED));
    if (signal.aborted) return finish(new LdapError(ABORTED));
    socket.once(event, onOk);
    socket.once("error", onLost);
    socket.once("close", onLost);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// ---- the connection ----

export class LdapConnection {
  #reader;
  #socket;
  #id = 1;
  #busy = false;

  constructor(socket, reader) {
    this.#socket = socket;
    this.#reader = reader;
  }

  async #run(fn) {
    if (this.#busy) throw new LdapError(BAD);
    this.#busy = true;
    try {
      return await fn();
    } catch (e) {
      const error = e instanceof LdapError ? e : new LdapError(LOST);
      this.#reader.fail(error); // a failed call ends the connection
      throw error;
    } finally {
      this.#busy = false;
    }
  }

  async #read(id) {
    const m = await this.#reader.next();
    if (m.id !== id) throw new LdapError(BAD);
    return m;
  }

  /** true for a right password, false for "invalid credentials"; any other answer throws. An empty password is never sent. */
  bind(dn, password) {
    if (typeof dn !== "string" || dn === "" || typeof password !== "string" || password === "") {
      return Promise.reject(new LdapError("an empty name or password is never sent to the directory"));
    }
    return this.#run(async () => {
      const id = this.#id++;
      this.#socket.write(bindRequest(id, dn, password));
      const m = await this.#read(id);
      if (m.tag !== 0x61) throw new LdapError(BAD);
      const code = resultCode(m);
      if (code === 0) return true;
      if (code === 49) return false;
      throw new LdapError(REFUSED);
    });
  }

  /** The entries (at most 2) whose `attribute` equals `value` below `base`: [{ dn, attrs: Map(lower-case name -> Buffer[]) }]. */
  search({ base, attribute, value, attributes }) {
    return this.#run(async () => {
      const id = this.#id++;
      this.#socket.write(searchRequest(id, base, attribute, value, attributes));
      const entries = [];
      let total = 0;
      for (;;) {
        const m = await this.#read(id);
        total += m.size;
        if (total > MAX_SEARCH) throw new LdapError(TOO_BIG);
        if (m.tag === 0x64) {
          if (entries.length >= MAX_ENTRIES) throw new LdapError(TOO_BIG);
          entries.push(parseEntry(m));
        } else if (m.tag === 0x73) {
          continue; // a referral: not followed
        } else if (m.tag === 0x65) {
          if (resultCode(m) === 0) return entries;
          throw new LdapError(REFUSED);
        } else throw new LdapError(BAD);
      }
    });
  }

  /** Ends the connection. The unbind is best effort; the socket is destroyed in any case. */
  close() {
    this.#reader.detach();
    const socket = this.#socket;
    if (socket.destroyed) return;
    socket.on("error", () => {});
    try {
      socket.end(unbindRequest(this.#id++));
    } catch {
      /* the socket is destroyed below */
    }
    const timer = setTimeout(() => socket.destroy(), 500);
    timer.unref();
    socket.once("close", () => clearTimeout(timer));
  }
}

/**
 * Opens a connection that is already TLS. `ldaps:` starts TLS at once; `ldap:` sends StartTLS first, needs a plain success answer
 * with no byte after it, and then upgrades. The certificate is always checked: `tlsOptions` can add a CA (tests) but never
 * turns the check off.
 */
export async function openLdap(url, signal, tlsOptions = {}) {
  if (signal.aborted) throw new LdapError(ABORTED);
  if (url.protocol !== "ldaps:" && url.protocol !== "ldap:") throw new LdapError(REFUSED);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const secure = url.protocol === "ldaps:";
  const port = Number.parseInt(url.port, 10) || (secure ? 636 : 389);
  const tlsConfig = { ...tlsOptions, host, port, servername: isIP(host) ? undefined : host, minVersion: "TLSv1.2", rejectUnauthorized: true };
  let socket;
  if (secure) {
    socket = tls.connect(tlsConfig);
    socket.on("error", () => {}); // errors reach the caller through waitFor and the reader
    await waitFor(socket, "secureConnect", signal);
  } else {
    const raw = net.connect({ host, port });
    raw.on("error", () => {});
    await waitFor(raw, "connect", signal);
    const reader = new Reader(raw, signal);
    try {
      raw.write(startTlsRequest(1));
      const m = await reader.next();
      if (m.id !== 1 || m.tag !== 0x78) throw new LdapError(BAD);
      if (resultCode(m) !== 0) throw new LdapError(REFUSED);
      if (reader.leftover !== 0) throw new LdapError(BAD); // plain text after the answer: a StartTLS injection
    } catch (e) {
      reader.fail(e instanceof LdapError ? e : new LdapError(LOST));
      throw reader.failure;
    }
    reader.detach();
    socket = tls.connect({ ...tlsConfig, socket: raw });
    socket.on("error", () => {});
    await waitFor(socket, "secureConnect", signal);
  }
  return new LdapConnection(socket, new Reader(socket, signal));
}
