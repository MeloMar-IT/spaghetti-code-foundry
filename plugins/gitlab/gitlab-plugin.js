import { X509Certificate } from "node:crypto";
import { constants } from "node:fs";
import fsp from "node:fs/promises";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { rootCertificates } from "node:tls";
import { createGitlabClient, validProject } from "./gitlab-client.js";
import { createGitlabPlatform } from "./gitlab-platform.js";
import { createGitlabSource } from "./gitlab-source.js";

export { createGitlabClient, createGitlabPlatform, createGitlabSource };

/** The plugin API version that added api.codePlatform. */
export const apiVersion = "0.9";
const ALLOWED = ["base_url", "token_secret", "project", "ca_file"];
/** What the plugin needs: its options, the stored token named in token_secret, and the host of the GitLab server. */
export const needs = { settings: [...ALLOWED], secrets: [{ option: "token_secret" }], hosts: [{ option: "base_url" }] };
const MAX_CA_BYTES = 1024 * 1024;
// mirrors PLATFORM_HOST_RE in src/config.ts (a test keeps them equal); a plugin cannot import from src/
const HOST_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const fail = (reason) => new Error(`gitlab plugin: ${reason}`);

/** The problem with a GitLab host name, or undefined: the host rule of src/config.ts, and no IP address and no localhost. */
export function gitlabHostProblem(host) {
  if (typeof host !== "string" || !HOST_RE.test(host)) return "a host name in lower case, without scheme or port";
  if (host === "localhost" || isIP(host) !== 0) return "an IP address or localhost is not a GitLab host";
  return undefined;
}

/**
 * Checks the options of the plugin. The errors name option keys only, never a value (a value may be a secret or an address).
 * Returns { origin, tokenSecret, project, caFile? }.
 */
export function parseGitlabOptions(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw fail("the options must be an object");
  for (const key of Object.keys(raw)) {
    if (ALLOWED.includes(key)) continue;
    if (/token|password|secret|key/i.test(key)) {
      throw fail("the access token is not an option: save it on the Credentials page as a token and name it with token_secret");
    }
    throw fail(`unknown option ${/^[A-Za-z_]{1,40}$/.test(key) ? `"${key}"` : "(invalid name)"}`);
  }
  const o = raw;
  const addr = "base_url must be an https address with a host name in lower case and no port, path, user or query, such as https://gitlab.com";
  if (typeof o.base_url !== "string" || !o.base_url.startsWith("https://")) throw fail(addr);
  let url;
  try {
    url = new URL(o.base_url);
  } catch {
    throw fail(addr);
  }
  // the host as written: the URL parser would lower-case it
  const written = o.base_url.slice("https://".length).split(/[/?#]/, 1)[0];
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash || url.pathname !== "/" || o.base_url.endsWith("?") || o.base_url.endsWith("#")) throw fail(addr);
  if (written !== url.hostname || gitlabHostProblem(written) !== undefined) throw fail(addr);
  const t = o.token_secret;
  if (typeof t !== "string" || t.length < 1 || t.length > 100 || t !== t.trim() || CONTROL.test(t) || t.toLowerCase().startsWith("repo:")) {
    throw fail("token_secret must be the name of a stored token (1 to 100 characters)");
  }
  if (!validProject(o.project)) throw fail("project must be a GitLab project path such as group/app");
  let caFile;
  if (o.ca_file !== undefined) {
    if (typeof o.ca_file !== "string" || o.ca_file.length < 1 || o.ca_file.length > 1024 || !isAbsolute(o.ca_file) || CONTROL.test(o.ca_file)) {
      throw fail("ca_file must be an absolute path of at most 1024 characters without control characters");
    }
    caFile = o.ca_file;
  }
  return { origin: `https://${url.hostname}`, tokenSecret: t, project: o.project, ...(caFile !== undefined ? { caFile } : {}) };
}

const defaultFs = {
  // O_NONBLOCK: opening a FIFO must not wait for a writer; fstat then refuses it
  open: (p) => fsp.open(p, constants.O_RDONLY | constants.O_NONBLOCK),
  fstat: (h) => h.stat(),
  read: (h, buf, off, len) => h.read(buf, off, len, null),
  close: (h) => h.close(),
};

/**
 * Reads the CA file once, through an opened handle: it must be a regular file of at most 1 MB and hold a PEM certificate.
 * The message never holds the path. `fs` is for tests: { open, fstat, read, close }.
 */
export async function readCaFile(path, fs = defaultFs) {
  const refused = () => fail("ca_file cannot be read or is not a PEM certificate");
  let handle;
  let pem;
  try {
    handle = await fs.open(path);
    const st = await fs.fstat(handle);
    if (!st?.isFile?.() || !(st.size <= MAX_CA_BYTES)) throw refused();
    const buf = Buffer.alloc(MAX_CA_BYTES + 1);
    let used = 0;
    while (used <= MAX_CA_BYTES) {
      const want = MAX_CA_BYTES + 1 - used;
      const got = await fs.read(handle, buf, used, want);
      const n = got?.bytesRead;
      if (!Number.isSafeInteger(n) || n < 0 || n > want) throw refused();
      if (n === 0) break;
      used += n;
    }
    if (used > MAX_CA_BYTES) throw refused();
    pem = buf.toString("utf8", 0, used);
    if (!pem.includes("-----BEGIN CERTIFICATE-----")) throw refused();
    void new X509Certificate(pem); // throws for a block that does not parse
  } catch {
    throw refused();
  } finally {
    if (handle !== undefined) {
      try {
        await fs.close(handle);
      } catch {
        /* a close that fails leaves nothing to do */
      }
    }
  }
  return pem;
}

/** `hooks` (tests only): { request?, fs?, fetch? }. The loader passes only `api`. */
export async function register(api, hooks = undefined) {
  if (typeof api?.workSource !== "function" || typeof api?.codePlatform !== "function" || typeof api?.secret !== "function") throw fail("needs plugin API 0.9 or later");
  const opts = parseGitlabOptions(api.options);
  const pem = opts.caFile !== undefined ? await readCaFile(opts.caFile, hooks?.fs) : undefined;
  let present = false;
  try {
    present = api.secret(opts.tokenSecret) !== undefined;
  } catch {
    present = false;
  }
  if (!present) console.warn("gitlab plugin: no access token is stored under the name given in token_secret; calls fail until an admin saves it on the Credentials page");
  const client = createGitlabClient(
    { origin: opts.origin },
    { token: () => api.secret(opts.tokenSecret), ...(pem !== undefined ? { ca: [...rootCertificates, pem] } : {}), request: hooks?.request, fetch: hooks?.fetch },
  );
  api.workSource(createGitlabSource({ project: opts.project }, client));
  api.codePlatform(createGitlabPlatform(client));
}
