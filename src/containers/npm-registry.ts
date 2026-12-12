/**
 * What the package cache (#1455) needs of the npm registry: the check of a cache key, and the checksums the registry
 * publishes for a package. The lookup never throws; a package it cannot give is not shared.
 */

export const NPM_REGISTRY = "https://registry.npmjs.org";
const KEY_PREFIX = "make-fetch-happen:request-cache:";
const NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const VERSION_RE = /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]{1,128})?(?:\+[0-9A-Za-z.-]{1,128})?$/;

export interface TarballKey {
  name: string;
  version: string;
  url: string;
}

/** The package and version of a cache key that is a tarball URL on registry.npmjs.org, or undefined for any other key. */
export function parseTarballKey(key: string): TarballKey | undefined {
  if (!key.startsWith(KEY_PREFIX) || key.length > 1024) return undefined;
  const url = key.slice(KEY_PREFIX.length);
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.protocol !== "https:" || u.host !== "registry.npmjs.org" || u.username !== "" || u.password !== "" || u.port !== "" || u.search !== "" || u.hash !== "") return undefined;
  if (u.href !== url) return undefined;
  const path = u.pathname.slice(1);
  const at = path.indexOf("/-/");
  if (at < 1) return undefined;
  const name = path.slice(0, at);
  const file = path.slice(at + 3);
  if (name.length > 214 || !NAME_RE.test(name)) return undefined;
  const unscoped = name.startsWith("@") ? name.slice(name.indexOf("/") + 1) : name;
  const prefix = `${unscoped}-`;
  if (!file.startsWith(prefix) || !file.endsWith(".tgz")) return undefined;
  const version = file.slice(prefix.length, file.length - 4);
  if (!VERSION_RE.test(version)) return undefined;
  return { name, version, url };
}

/** version → `dist.integrity` of one package, or undefined when the registry cannot say. */
export type RegistryLookup = (name: string, signal: AbortSignal) => Promise<ReadonlyMap<string, string> | undefined>;

async function readCapped(res: Response, maxBytes: number): Promise<string | undefined> {
  if (!res.body) return undefined;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The real lookup: the abbreviated packument from registry.npmjs.org, https only, no redirect, with a timeout and a size cap. */
export function npmRegistryLookup(fetchImpl: typeof fetch = fetch, timeoutMs = 20_000, maxBytes = 64 * 1024 * 1024): RegistryLookup {
  return async (name, signal) => {
    if (!NAME_RE.test(name) || name.length > 214) return undefined;
    const ctl = new AbortController();
    const abort = (): void => ctl.abort();
    if (signal.aborted) return undefined;
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, timeoutMs);
    try {
      const res = await fetchImpl(`${NPM_REGISTRY}/${name.replace("/", "%2f")}`, {
        headers: { accept: "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8" },
        redirect: "error",
        signal: ctl.signal,
      });
      if (res.status !== 200) return undefined;
      const text = await readCapped(res, maxBytes);
      if (text === undefined) return undefined;
      const json: unknown = JSON.parse(text);
      if (typeof json !== "object" || json === null) return undefined;
      const versions = (json as { versions?: unknown }).versions;
      if (typeof versions !== "object" || versions === null) return undefined;
      const out = new Map<string, string>();
      for (const [v, meta] of Object.entries(versions)) {
        const dist = typeof meta === "object" && meta !== null ? (meta as { dist?: unknown }).dist : undefined;
        const integrity = typeof dist === "object" && dist !== null ? (dist as { integrity?: unknown }).integrity : undefined;
        if (typeof integrity === "string") out.set(v, integrity);
      }
      return out;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  };
}
