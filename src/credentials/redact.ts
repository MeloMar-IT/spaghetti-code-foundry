import { statSync } from "node:fs";
import { basename } from "node:path";
import { StoreError } from "../auth/store.js";
import { KeyError, secretBackend } from "./keychain.js";
import { findMasterKeys, knownKeyValues } from "./key-source.js";
import { PUBLIC_KEY_RE } from "./ssh-keygen.js";
import { allSecrets, credentialsPath, TOKEN_MIN } from "./store.js";

export const REDACTED = "[redacted]";
export const CANNOT_READ = "the stored credentials cannot be read, so no output can be shown safely";
/** A line shorter than this is only matched as a whole line (a key's last line may be `==`). */
const SHORT = 8;
const FLUSH_AT = 70_000;
/** The longest secret that can be saved (an ssh-key) — what a very long line keeps back when it is cut. */
const HOLD_BACK = 16_384;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The texts a secret can appear as in output: raw, JSON-escaped and URL-encoded. */
function variants(s: string): string[] {
  const out = new Set([s, JSON.stringify(s).slice(1, -1), encodeURIComponent(s)]);
  return [...out].filter(Boolean);
}

export interface Match {
  start: number;
  end: number;
}

export interface Redactor {
  readonly empty: boolean;
  redact(text: string): string;
  /** Where the secrets are in the text, looking from the position `from` on (default: the start). */
  find(text: string, from?: number): Match[];
  /** The length of the longest pattern. */
  readonly maxLen: number;
}

export const emptyRedactor: Redactor = { empty: true, redact: (t) => t, find: () => [], maxLen: 0 };

/** Builds a redactor for the secrets. Multi-line keys are also matched line by line. */
export function makeRedactor(secrets: string[]): Redactor {
  const long = new Set<string>();
  const short = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    for (const v of variants(secret)) long.add(v);
    if (!secret.includes("\n")) continue;
    for (const raw of secret.split("\n")) {
      const line = raw.replace(/\r$/, "").trim();
      if (!line || /^-----(BEGIN|END) /.test(line)) continue;
      for (const v of variants(line)) (line.length >= SHORT ? long : short).add(v);
    }
  }
  // longest first, so a secret that starts another one leaves no tail
  const sources = [...long].sort((a, b) => b.length - a.length).map(esc);
  const before = String.raw`(?<=(?:^|\n|\\n)[ \t]*)`;
  const after = String.raw`(?=$|\r|\n|\\n|\\r|")`;
  for (const s of [...short].sort((a, b) => b.length - a.length)) sources.push(`${before}${esc(s)}${after}`);
  if (!sources.length) return emptyRedactor;
  const re = new RegExp(sources.join("|"), "g");
  const maxLen = Math.max(...[...long, ...short].map((s) => s.length));

  const find = (text: string, from = 0): Match[] => {
    const found: Match[] = [];
    re.lastIndex = from;
    for (const m of text.matchAll(re)) if (m[0].length) found.push({ start: m.index!, end: m.index! + m[0].length });
    re.lastIndex = 0;
    return found;
  };
  const redact = (text: string) => {
    let out = "";
    let at = 0;
    for (const m of find(text)) {
      out += text.slice(at, m.start) + REDACTED;
      at = m.end;
    }
    return out + text.slice(at);
  };
  return { empty: false, redact, find, maxLen };
}

export interface StreamRedactor {
  write(text: string): void;
  end(): void;
  /** How many characters of the newest text the filter holds back (not released to the sink yet). */
  held(): number;
}

/**
 * A line-buffered filter. `current` is asked on every call, so a secret that is saved while a process runs is
 * redacted from then on. An unfinished line is held until a newline or `end()`, or until it is very long.
 */
export function redactStream(sink: (text: string) => void, current: () => Redactor = () => emptyRedactor): StreamRedactor {
  let pending = "";
  return {
    write(text) {
      const r = current();
      // unfinished lines are always held: a secret may be saved between the two halves of a token
      pending += text;
      const nl = pending.lastIndexOf("\n");
      if (nl >= 0) {
        sink(r.redact(pending.slice(0, nl + 1)));
        pending = pending.slice(nl + 1);
      }
      if (pending.length > FLUSH_AT) {
        // hold back the last `maxLen` characters, and any match that crosses the cut
        let cut = pending.length - Math.max(r.maxLen, HOLD_BACK);
        for (const m of r.find(pending)) if (m.start < cut && m.end > cut) cut = m.start;
        if (cut > 0) {
          sink(r.redact(pending.slice(0, cut)));
          pending = pending.slice(cut);
        }
      }
    },
    held() {
      return pending.length;
    },
    end() {
      if (pending) sink(current().redact(pending));
      pending = "";
    },
  };
}

/** Hides what either redactor hides (overlapping matches become one). */
export function combineRedactors(a: Redactor, b: Redactor): Redactor {
  if (b.empty) return a;
  if (a.empty) return b;
  const find = (text: string): Match[] => {
    const all = [...a.find(text), ...b.find(text)].sort((x, y) => x.start - y.start || y.end - x.end);
    const out: Match[] = [];
    for (const m of all) {
      const last = out.at(-1);
      if (last && m.start <= last.end) last.end = Math.max(last.end, m.end);
      else out.push({ ...m });
    }
    return out;
  };
  const redact = (text: string) => {
    let out = "";
    let at = 0;
    for (const m of find(text)) {
      out += text.slice(at, m.start) + REDACTED;
      at = m.end;
    }
    return out + text.slice(at);
  };
  return { empty: false, redact, find, maxLen: Math.max(a.maxLen, b.maxLen) };
}

// ---- the live set, from credentials.json -------------------------------------------------------------

let cache: { sig: string; redactor: Redactor } | undefined;

/** Used when the store changed and cannot be read: new secrets are unknown, so everything is hidden. */
export const BLOCKED: Redactor = {
  empty: false,
  redact: (t) => (t ? CANNOT_READ : t),
  find: (t) => (t ? [{ start: 0, end: t.length }] : []),
  maxLen: 0,
};

function signature(): string {
  const path = credentialsPath();
  try {
    const st = statSync(path);
    return `${path}:${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return `${path}:none`;
  }
}

/** Names of variables whose values are provider keys. Add-only until restart. */
const keyVarNames = new Set<string>();

/**
 * Hides the values of these variables (read from the server's environment) in output, like stored credentials.
 * A value shorter than a stored token may be (`TOKEN_MIN`) is not hidden: it would damage all output. Returns the names
 * that are set but too short.
 */
export function hideKeyVars(names: Iterable<string>): string[] {
  const tooShort: string[] = [];
  for (const name of names) {
    keyVarNames.add(name);
    const v = process.env[name];
    if (v && v.length < TOKEN_MIN) tooShort.push(name);
  }
  return tooShort;
}

/** Other sources of secret values, by name (such as the AI token of the Keychain). Asked on every call, so they must be cheap. */
const valueSources = new Map<string, () => Iterable<string>>();

/** Hides the values this source gives, like those of the key variables. The same name replaces the earlier source. */
export function hideValueSource(name: string, values: () => Iterable<string>): void {
  valueSources.set(name, values);
}

function keyVarValues(): string[] {
  const out = new Set<string>();
  // the master key of the secret file (hex), as far as this process has read it
  for (const v of knownKeyValues()) out.add(v);
  for (const values of valueSources.values()) {
    for (const v of values()) if (v.length >= TOKEN_MIN) out.add(v);
  }
  for (const name of keyVarNames) {
    const v = process.env[name];
    if (v && v.length >= TOKEN_MIN) out.add(v);
  }
  return [...out];
}

/** The redactor for every stored secret. One `stat` while the file is unchanged. Throws StoreError or KeyError. */
/**
 * Reads the master key sources again (file backend), so a key that was replaced or made readable since the last call is
 * hidden too. Keys read earlier stay hidden (`knownKeyValues` only grows). A key source that cannot be read now hides nothing new.
 */
function refreshMasterKeys(): void {
  if (secretBackend() !== "file") return;
  try {
    findMasterKeys();
  } catch {
    // the keys read before are still hidden; the store read below reports a key that is not usable
  }
}

export function secretRedactor(): Redactor {
  refreshMasterKeys();
  const fileSig = signature();
  if (cache?.sig === `${fileSig}|${keyVarValues().join("\0")}`) return cache.redactor;
  const secrets = allSecrets();
  // listed after allSecrets: reading the stored secrets may have loaded the master key
  const values = keyVarValues();
  const redactor = makeRedactor([...secrets, ...values]);
  cache = { sig: `${fileSig}|${values.join("\0")}`, redactor };
  return redactor;
}

/** Like `secretRedactor`, but never throws: when the changed store cannot be read it hides everything (fail closed). */
export function liveRedactor(): Redactor {
  try {
    return secretRedactor();
  } catch {
    return BLOCKED;
  }
}

/**
 * Where the kept public keys stand in JSON text: each one as a whole string value (not an object key, not part of a
 * longer string), as `[start, end)` of the key itself.
 */
function keptSpans(text: string, keep: string[]): Match[] {
  const spans: Match[] = [];
  for (const key of new Set(keep)) {
    if (!PUBLIC_KEY_RE.test(key)) continue;
    for (let at = text.indexOf(key); at >= 0; at = text.indexOf(key, at + 1)) {
      const end = at + key.length;
      if (text[at - 1] !== '"' || text[end] !== '"' || !":[,".includes(text[at - 2] ?? "x")) continue;
      // an object key is followed by ":"
      if (text[end + 1] === ":") continue;
      spans.push({ start: at, end });
    }
  }
  return spans;
}

/**
 * Like `r.redact`, but a public key in `keep` stays whole where it is a complete JSON string value. A public key is not a
 * secret, yet a stored token can be part of it (such as "ssh-ed25519"). A secret that reaches outside the key is still
 * replaced, also when it overlaps a secret that lies inside the key (the text is scanned again after each match left).
 */
export function redactKeeping(r: Redactor, text: string, keep: string[]): string {
  if (r === BLOCKED || r.empty) return r.redact(text);
  const spans = keep.length ? keptSpans(text, keep) : [];
  if (!spans.length) return r.redact(text);
  let out = "";
  let at = 0;
  let pos = 0;
  for (;;) {
    const m = r.find(text, pos)[0];
    if (!m) break;
    if (spans.some((s) => m.start >= s.start && m.end <= s.end)) {
      pos = m.start + 1;
      continue;
    }
    out += text.slice(at, m.start) + REDACTED;
    at = pos = m.end;
  }
  return out + text.slice(at);
}

/**
 * JSON text of a value with the stored secrets hidden, for API answers. `keep` lists public keys that stay readable
 * (see `redactKeeping`). `undefined` when the store cannot be read.
 */
export function redactedJson(value: unknown, keep: string[] = []): string | undefined {
  const r = liveRedactor();
  const text = JSON.stringify(value);
  if (r === BLOCKED) return undefined;
  return r.empty ? text : redactKeeping(r, text, keep);
}

/** Throws a KeyError that starts with "the stored credentials cannot be read" when the store cannot be used. */
export function requireRedaction(): Redactor {
  try {
    return secretRedactor();
  } catch (e) {
    const why = e instanceof StoreError ? `${basename(e.file)} is not valid` : e instanceof KeyError ? e.message : "unexpected error";
    throw new KeyError("failed", `the stored credentials cannot be read (${why}); fix that before runs can start`);
  }
}

/** Redacts one text (a log line, an error message). */
export function redactText(text: string): string {
  return liveRedactor().redact(text);
}

/** Forgets the cached set (tests). */
export function resetRedactCache(): void {
  cache = undefined;
  keyVarNames.clear();
  valueSources.clear();
}
