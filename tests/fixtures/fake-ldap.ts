import net from "node:net";
import tls from "node:tls";
import { berEncode, berRead } from "../../plugins/ldap/ldap-client.js";
import { selfSignedCert } from "../helpers/self-signed-cert.js";

/**
 * A fake LDAP directory on loopback TLS (#1708): LDAPS, or plain with StartTLS. The certificate is made in memory. It matches a
 * search filter exactly (case-sensitive, on the bytes), and records the plain text it received before the TLS upgrade and the
 * DNs of the binds (never a password).
 */

export type FakeLdapBehaviour =
  | "refuse-starttls"
  | "plaintext-after-starttls"
  | "ignore-size-limit"
  | "flood"
  | "bad-length"
  | "hang"
  | "refuse-service";

export interface FakeEntry {
  dn: string;
  password?: string;
  attrs: Record<string, (string | Buffer)[]>;
}
export interface FakeLdapOptions {
  mode: "ldaps" | "starttls";
  serviceDn: string;
  servicePassword: string;
  entries: FakeEntry[];
  behaviour?: FakeLdapBehaviour;
}
export interface FakeLdap {
  url: string;
  /** The certificate to trust. */
  ca: string;
  /** Everything the server read before the TLS upgrade. */
  plaintext: Buffer[];
  /** The DN of each bind, in order. */
  binds: string[];
  /** The search filters received: attribute and value bytes. */
  searches: { attribute: string; value: Buffer }[];
  /** Resolves when no connection is open. */
  idle(): Promise<void>;
  close(): Promise<void>;
}

const TAG_OCTET = 0x04;
const octet = (v: string | Buffer) => berEncode(TAG_OCTET, Buffer.isBuffer(v) ? v : Buffer.from(v, "utf8"));
const enumValue = (n: number) => berEncode(0x0a, Buffer.from([n]));
const frame = (id: number, op: Buffer) => berEncode(0x30, [berEncode(0x02, Buffer.from([id])), op]);
const result = (code: number) => [enumValue(code), octet(""), octet("")];

interface Part {
  tag: number;
  bytes: Buffer;
}
function parts(buf: Buffer): Part[] {
  const out: Part[] = [];
  let o = 0;
  while (o < buf.length) {
    const el = berRead(buf, o) as { tag: number; start: number; end: number } | undefined;
    if (!el) throw new Error("fake ldap: bad request");
    out.push({ tag: el.tag, bytes: buf.subarray(el.start, el.end) });
    o = el.end;
  }
  return out;
}

export async function fakeLdap(options: FakeLdapOptions): Promise<FakeLdap> {
  const { key, cert } = selfSignedCert();
  const plaintext: Buffer[] = [];
  const binds: string[] = [];
  const searches: { attribute: string; value: Buffer }[] = [];
  const sockets = new Set<net.Socket>();
  const waiting: (() => void)[] = [];
  const settle = () => {
    if (sockets.size === 0) for (const w of waiting.splice(0)) w();
  };

  const track = (s: net.Socket) => {
    sockets.add(s);
    s.on("error", () => {});
    s.on("close", () => {
      sockets.delete(s);
      settle();
    });
  };

  const attrsOf = (e: FakeEntry): Map<string, (string | Buffer)[]> => new Map(Object.entries(e.attrs).map(([k, v]) => [k.toLowerCase(), v]));
  const matches = (e: FakeEntry, attribute: string, value: Buffer): boolean =>
    (attrsOf(e).get(attribute.toLowerCase()) ?? []).some((v) => (Buffer.isBuffer(v) ? v : Buffer.from(v, "utf8")).equals(value));

  function entryMessage(id: number, e: FakeEntry, wanted: string[]): Buffer {
    const have = attrsOf(e);
    const list = wanted.filter((w) => have.has(w.toLowerCase())).map((w) => berEncode(0x30, [octet(w), berEncode(0x31, (have.get(w.toLowerCase()) ?? []).map((v) => octet(v)))]));
    return frame(id, berEncode(0x64, [octet(e.dn), berEncode(0x30, list)]));
  }

  function handle(socket: net.Socket, id: number, op: Part): void {
    const b = options.behaviour;
    if (op.tag === 0x42) {
      socket.end();
      return;
    }
    if (op.tag === 0x60) {
      const [, dn, pw] = parts(op.bytes);
      const name = dn?.bytes.toString("utf8") ?? "";
      const password = pw?.bytes.toString("utf8") ?? "";
      binds.push(name);
      if (b === "hang") return;
      const ok =
        (name === options.serviceDn && password === options.servicePassword && b !== "refuse-service") ||
        options.entries.some((e) => e.dn === name && e.password === password);
      socket.write(frame(id, berEncode(0x61, result(ok ? 0 : 49))));
      return;
    }
    if (op.tag === 0x63) {
      if (b === "hang") return;
      if (b === "flood") return void socket.write(Buffer.from([0x30, 0x83, 0x04, 0xb0, 0x00, 0x02, 0x01, 0x01])); // 300 KiB declared
      if (b === "bad-length") return void socket.write(Buffer.from([0x30, 0x80, 0x02, 0x01, 0x01]));
      const p = parts(op.bytes);
      const sizeLimit = p[3]?.bytes.readUInt8(0) ?? 0;
      const filter = parts(p[6]?.bytes ?? Buffer.alloc(0));
      const attribute = filter[0]?.bytes.toString("utf8") ?? "";
      const value = Buffer.from(filter[1]?.bytes ?? Buffer.alloc(0));
      const wanted = parts(p[7]?.bytes ?? Buffer.alloc(0)).map((x) => x.bytes.toString("utf8"));
      searches.push({ attribute, value });
      const found = options.entries.filter((e) => matches(e, attribute, value));
      const sent = b === "ignore-size-limit" ? found : found.slice(0, sizeLimit);
      const messages = sent.map((e) => entryMessage(id, e, wanted));
      messages.push(frame(id, berEncode(0x65, result(sent.length < found.length ? 4 : 0))));
      socket.write(Buffer.concat(messages));
    }
  }

  function serve(socket: net.Socket): void {
    let buf = Buffer.alloc(0);
    socket.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const el = berRead(buf, 0) as { tag: number; start: number; end: number } | undefined;
        if (!el) return;
        const [idPart, op] = parts(buf.subarray(el.start, el.end));
        buf = buf.subarray(el.end);
        if (idPart && op) handle(socket, idPart.bytes.readUInt8(0), op);
      }
    });
  }

  const tlsOptions = { key, cert };
  const server =
    options.mode === "ldaps"
      ? tls.createServer(tlsOptions, (s) => {
          track(s);
          serve(s);
        })
      : net.createServer((raw) => {
          track(raw);
          const onPlain = (d: Buffer) => {
            plaintext.push(Buffer.from(d));
            const el = berRead(d, 0) as { tag: number; start: number; end: number } | undefined;
            const [idPart, op] = el ? parts(d.subarray(el.start, el.end)) : [];
            if (!idPart || op?.tag !== 0x77) return void raw.destroy();
            const id = idPart.bytes.readUInt8(0);
            if (options.behaviour === "refuse-starttls") {
              raw.write(frame(id, berEncode(0x78, result(2))));
              return;
            }
            raw.off("data", onPlain);
            const answer = frame(id, berEncode(0x78, result(0)));
            raw.write(options.behaviour === "plaintext-after-starttls" ? Buffer.concat([answer, Buffer.from([0x30, 0x03, 0x02, 0x01, 0x07])]) : answer);
            const secured = new tls.TLSSocket(raw, { isServer: true, ...tlsOptions });
            track(secured);
            serve(secured);
          };
          raw.on("data", onPlain);
        });
  server.on("tlsClientError", () => {});
  server.on("error", () => {});
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  const scheme = options.mode === "ldaps" ? "ldaps" : "ldap";
  return {
    url: `${scheme}://127.0.0.1:${port}`,
    ca: cert,
    plaintext,
    binds,
    searches,
    idle: () => (sockets.size === 0 ? Promise.resolve() : new Promise<void>((resolve) => void waiting.push(resolve))),
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
