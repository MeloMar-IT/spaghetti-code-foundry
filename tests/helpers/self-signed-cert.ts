import { generateKeyPairSync, sign } from "node:crypto";

/**
 * A throw-away self-signed certificate for loopback TLS tests (CN=localhost, SAN localhost and 127.0.0.1, valid one day each way),
 * made in memory with node:crypto: no key or certificate is ever written to a file or committed.
 */

const lenBytes = (n: number): Buffer => {
  if (n < 0x80) return Buffer.from([n]);
  if (n <= 0xff) return Buffer.from([0x81, n]);
  return Buffer.from([0x82, n >> 8, n & 0xff]);
};
const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), lenBytes(body.length), body]);
};
const oid = (dotted: string): Buffer => {
  const n = dotted.split(".").map((x) => Number.parseInt(x, 10));
  const bytes: number[] = [(n[0] ?? 0) * 40 + (n[1] ?? 0)];
  for (const v of n.slice(2)) {
    const chunk: number[] = [v & 0x7f];
    let rest = v >> 7;
    while (rest > 0) {
      chunk.unshift((rest & 0x7f) | 0x80);
      rest >>= 7;
    }
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
};
const utcTime = (d: Date): Buffer => {
  const p = (x: number) => String(x).padStart(2, "0");
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return der(0x17, Buffer.from(s, "ascii"));
};

/**
 * `names` are the DNS names of the certificate (default `["localhost"]`); the subject CN is the first one. The certificate
 * is its own CA (CA:TRUE) and allows server use (extended key usage serverAuth), so its PEM can be a CA file for git.
 */
export function selfSignedCert(o: { names?: readonly string[] } = {}): { key: string; cert: string } {
  const dns = o.names && o.names.length > 0 ? o.names : ["localhost"];
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const algorithm = der(0x30, oid("1.2.840.10045.4.3.2")); // ecdsa-with-SHA256
  const name = der(0x30, der(0x31, der(0x30, oid("2.5.4.3"), der(0x0c, Buffer.from(dns[0] ?? "localhost", "ascii")))));
  const now = Date.now();
  const validity = der(0x30, utcTime(new Date(now - 86_400_000)), utcTime(new Date(now + 86_400_000)));
  const names = der(0x30, ...dns.map((n) => der(0x82, Buffer.from(n, "ascii"))), der(0x87, Buffer.from([127, 0, 0, 1])));
  const extensions = der(
    0xa3,
    der(
      0x30,
      der(0x30, oid("2.5.29.17"), der(0x04, names)),
      der(0x30, oid("2.5.29.19"), der(0x04, der(0x30, Buffer.from([0x01, 0x01, 0xff])))),
      der(0x30, oid("2.5.29.37"), der(0x04, der(0x30, oid("1.3.6.1.5.5.7.3.1")))), // extendedKeyUsage: serverAuth
    ),
  );
  const tbs = der(
    0x30,
    der(0xa0, Buffer.from([0x02, 0x01, 0x02])),
    Buffer.from([0x02, 0x01, 0x01]),
    algorithm,
    name,
    validity,
    name,
    publicKey.export({ type: "spki", format: "der" }),
    extensions,
  );
  const signature = sign("sha256", tbs, privateKey);
  const cert = der(0x30, tbs, algorithm, der(0x03, Buffer.from([0x00]), signature));
  const pem = (label: string, body: Buffer) => `-----BEGIN ${label}-----\n${body.toString("base64").replace(/(.{64})/g, "$1\n")}\n-----END ${label}-----\n`;
  return { key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), cert: pem("CERTIFICATE", cert) };
}
