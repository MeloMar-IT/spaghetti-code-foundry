// Checks of the optional recovery fields of an incident record (#1921). Kept apart from incidents.ts: postmortem.ts imports values
// from it, so a value import back would make a load-order cycle.
import type { ProductFaultFacts } from "./postmortem.js";

const MAX_TEXT = 10_000;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isTime = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));
const isText = (v: unknown): v is string => typeof v === "string" && v.length <= MAX_TEXT;
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}(?:\[bot\])?$/;

/** The login of an account in lower case; undefined when the value has not the shape of one. */
export function cleanLogin(v: unknown): string | undefined {
  return typeof v === "string" && LOGIN.test(v) ? v.toLowerCase() : undefined;
}

/** The copy of a product fault's facts, checked field by field. Undefined when any part is damaged: the copy is dropped as a whole. */
export function cleanFaultFacts(v: unknown): ProductFaultFacts | undefined {
  if (!isObject(v)) return undefined;
  const { id, title, count, firstSeen, lastSeen } = v;
  if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id) || !isText(title)) return undefined;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || !isTime(firstSeen) || !isTime(lastSeen)) return undefined;
  const out: ProductFaultFacts = { id, title, count, firstSeen, lastSeen };
  for (const k of ["frame", "cause"] as const) {
    const t = v[k];
    if (t === undefined) continue;
    if (!isText(t)) return undefined;
    out[k] = t;
  }
  if (v.story !== undefined) {
    const s = v.story;
    if (!isObject(s) || typeof s.issue !== "number" || !Number.isSafeInteger(s.issue) || s.issue <= 0 || !isTime(s.at)) return undefined;
    out.story = { issue: s.issue, at: s.at };
  }
  if (v.urgentAt !== undefined) {
    if (!isTime(v.urgentAt)) return undefined;
    out.urgentAt = v.urgentAt;
  }
  if (v.release !== undefined) {
    const r = v.release;
    if (!isObject(r) || !isText(r.tag) || !isTime(r.at)) return undefined;
    out.release = { tag: r.tag, at: r.at };
  }
  if (v.check !== undefined) {
    const c = v.check;
    if (!isObject(c) || (c.state !== "gone" && c.state !== "back") || (c.at !== undefined && !isTime(c.at))) return undefined;
    out.check = { state: c.state, ...(c.at !== undefined ? { at: c.at } : {}) };
  }
  return out;
}
