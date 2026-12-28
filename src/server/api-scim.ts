import type { IncomingMessage, ServerResponse } from "node:http";
import { basename } from "node:path";
import { z } from "zod";
import { GroupNameSchema } from "../auth/group-roles.js";
import {
  MAX_GROUP_MEMBERS,
  ScimStoreError,
  createScimGroup,
  createScimUser,
  deleteScimGroup,
  getScimGroup,
  getScimUser,
  listScimGroups,
  listScimUsers,
  scimTokenFits,
  unlinkScimUser,
  updateScimGroup,
  updateScimUser,
  type ScimGroup,
  type ScimUser,
} from "../auth/scim-store.js";
import { StoreError } from "../auth/store.js";
import { UserError, getUser } from "../auth/users.js";
import { retiredState } from "../data/install.js";
import { factoryHome, homeMoved } from "../home.js";
import { cancelAccountNow } from "./account-work.js";
import { WindowLimiter, readRawBody } from "./api-product-faults.js";
import { localGateway } from "./gateway.js";
import { HttpError } from "./http.js";
import { clientAddress, requestAccess } from "./net.js";
import type { ApiContext } from "./server.js";

/**
 * SCIM 2.0 (#1709): /api/scim/v2/Users and /Groups for the company directory. No session: a bearer token (`scf_scim_…`, kept only as a
 * SHA-256) is the check, and only over HTTPS or from this computer. Every answer is SCIM JSON with fixed text: nothing a caller sent
 * (a user name, a group name) comes back in an error, a log line or an audit line. Supported: filter `eq` on the names and ids,
 * `startIndex`/`count`, `excludedAttributes=members`, PATCH with add, replace and remove. Unknown attributes and paths are ignored.
 */
const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
const LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";
const MAX_BODY = 1_000_000;
const MAX_OPERATIONS = 100;
const PER_CLIENT = 300;
const WINDOW_MS = 60_000;
const UNAUTHORIZED = "SCIM is not set up, or the token is not valid";
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROL_ALL = /[\u0000-\u001f\u007f-\u009f]/g;
/** A UUID by the same schema the stores use (z.uuid), so a value that passes here can always be stored and read back (S1). */
const isUuid = (v: unknown): v is string => typeof v === "string" && z.uuid().safeParse(v).success;
const MEMBER_PATH = /^members\[value eq "([0-9a-fA-F-]{36})"\]$/i;
const FILTER = /^([A-Za-z.]{1,40}) eq "([^"]{0,256})"$/i;

/** An answer the route makes on purpose: its text is fixed. */
export class ScimError extends Error {
  constructor(
    public status: number,
    message: string,
    public scimType?: string,
    public headers: Record<string, string> = {},
  ) {
    super(message);
  }
}
const bad = (type: string, detail: string) => new ScimError(400, detail, type);
const notFound = () => new ScimError(404, "resource not found");

// ---- pure helpers (unit tested) ----------------------------------------------------------------------

const obj = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
/** An attribute by name, in any case (SCIM names are case-insensitive). */
const pick = (o: Record<string, unknown>, name: string): unknown => o[Object.keys(o).find((k) => k.toLowerCase() === name.toLowerCase()) ?? ""];

/** `attr eq "value"` for one of the `allowed` attributes. Anything else, and a text over 400 characters, is `invalidFilter`. */
export function parseScimFilter(text: string, allowed: readonly string[]): { attr: string; value: string } {
  const m = text.length > 400 ? null : FILTER.exec(text);
  const attr = m ? allowed.find((a) => a.toLowerCase() === m[1]?.toLowerCase()) : undefined;
  if (!m || !attr) throw bad("invalidFilter", "only an equality filter on a supported attribute is supported");
  return { attr, value: m[2] ?? "" };
}

const text = (v: unknown, what: string): string => {
  const t = typeof v === "string" ? v.trim() : "";
  if (t.length < 1 || t.length > 256 || CONTROL.test(t)) throw bad("invalidValue", `${what} is not valid`);
  return t;
};
const soft = (v: unknown): string => (typeof v === "string" ? v.replace(CONTROL_ALL, "").trim() : "");
function flag(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "string" && /^(?:true|false)$/i.test(v.trim())) return v.trim().toLowerCase() === "true";
  throw bad("invalidValue", "active must be true or false");
}

/** What a user body or patch says: only the attributes the Foundry knows. */
export interface UserFields {
  userName?: string;
  externalId?: string;
  displayName?: string;
  formatted?: string;
  given?: string;
  family?: string;
  active?: boolean;
}

function setUserField(f: UserFields, path: string, value: unknown): void {
  switch (path.toLowerCase()) {
    case "active":
      f.active = flag(value);
      break;
    case "username":
      f.userName = text(value, "userName");
      break;
    case "externalid":
      f.externalId = text(value, "externalId");
      break;
    case "displayname":
      f.displayName = soft(value);
      break;
    case "name.formatted":
      f.formatted = soft(value);
      break;
    case "name.givenname":
      f.given = soft(value);
      break;
    case "name.familyname":
      f.family = soft(value);
      break;
    case "name":
      for (const [k, v] of Object.entries(obj(value) ?? {})) setUserField(f, `name.${k}`, v);
      break;
    default:
      break; // an attribute the Foundry does not keep is ignored
  }
}

export function readUserBody(body: Record<string, unknown>): UserFields {
  const f: UserFields = {};
  for (const [k, v] of Object.entries(body)) setUserField(f, k, v);
  return f;
}

/** The operations of a PatchOp body, checked: `op` in any case, at most 100. */
function operations(body: Record<string, unknown>): { op: "add" | "replace" | "remove"; path: string | undefined; value: unknown }[] {
  const ops = pick(body, "Operations");
  if (!Array.isArray(ops) || ops.length > MAX_OPERATIONS) throw bad("invalidSyntax", "Operations must be a list of at most 100 operations");
  return ops.map((o) => {
    const one = obj(o);
    const op = typeof one?.op === "string" ? one.op.toLowerCase() : "";
    if (!one || (op !== "add" && op !== "replace" && op !== "remove")) throw bad("invalidSyntax", "an operation is not valid");
    return { op, path: typeof one.path === "string" && one.path !== "" ? one.path : undefined, value: one.value };
  });
}

/** The attributes a PatchOp body changes on a user. */
export function userPatch(body: Record<string, unknown>): UserFields {
  const f: UserFields = {};
  for (const { op, path, value } of operations(body)) {
    if (op === "remove") continue; // nothing the Foundry keeps can be removed
    if (path !== undefined) setUserField(f, path, value);
    else for (const [k, v] of Object.entries(obj(value) ?? {})) setUserField(f, k, v);
  }
  return f;
}

/** The account name: the first non-empty of display name, formatted name, given and family name, and (when `fallback`) the user name. */
export function accountName(f: UserFields, fallback: boolean): string | undefined {
  const tidy = (s: string | undefined) => (s ?? "").replace(CONTROL_ALL, "").trim().slice(0, 100).trim();
  const names = [f.displayName, f.formatted, `${f.given ?? ""} ${f.family ?? ""}`, fallback ? f.userName : undefined].map(tidy);
  return names.find((n) => n !== "");
}

export interface GroupFields {
  displayName?: string;
  externalId?: string;
  members?: string[];
}

function membersOf(v: unknown): string[] {
  if (!Array.isArray(v)) throw bad("invalidValue", "members must be a list");
  if (v.length > MAX_GROUP_MEMBERS) throw bad("full", "the groups have too many members");
  return v.map((m) => {
    const id = obj(m) ? pick(obj(m) ?? {}, "value") : undefined;
    if (!isUuid(id)) throw bad("invalidValue", "a member is not valid");
    return id.toLowerCase();
  });
}

function groupName(v: unknown): string {
  const r = GroupNameSchema.safeParse(v);
  if (!r.success) throw bad("invalidValue", "displayName is not valid");
  return r.data;
}

export function readGroupBody(body: Record<string, unknown>): GroupFields {
  const f: GroupFields = {};
  const name = pick(body, "displayName");
  if (name !== undefined) f.displayName = groupName(name);
  const ext = pick(body, "externalId");
  if (ext !== undefined) f.externalId = text(ext, "externalId");
  const members = pick(body, "members");
  if (members !== undefined) f.members = membersOf(members);
  return f;
}

/** The name and members of a group after a PatchOp body: add or replace `members`, remove one or all, replace `displayName`. */
export function applyGroupPatch(cur: { displayName: string; members: readonly string[] }, body: Record<string, unknown>): { displayName: string; members: string[] } {
  let displayName = cur.displayName;
  let members = [...cur.members];
  const put = (op: "add" | "replace", value: unknown) => {
    const given = membersOf(value);
    members = op === "add" ? [...new Set([...members, ...given])] : [...new Set(given)];
  };
  for (const { op, path, value } of operations(body)) {
    const p = path?.toLowerCase();
    if (op === "remove") {
      const one = path === undefined ? null : MEMBER_PATH.exec(path);
      if (one) members = members.filter((m) => m !== one[1]?.toLowerCase());
      else if (p === "members") {
        const drop = new Set(value === undefined ? members : membersOf(value));
        members = members.filter((m) => !drop.has(m));
      }
    } else if (p === "members") put(op, value);
    else if (p === "displayname") displayName = groupName(value);
    else if (p === undefined) {
      const o = obj(value) ?? {};
      const name = pick(o, "displayName");
      if (name !== undefined) displayName = groupName(name);
      const given = pick(o, "members");
      if (given !== undefined) put(op, given);
    }
  }
  return { displayName, members };
}

export const userResource = (u: ScimUser) => ({
  schemas: [USER_SCHEMA],
  id: u.account.id,
  externalId: u.account.id,
  userName: u.link.userName,
  displayName: u.account.name,
  name: { formatted: u.account.name },
  active: u.account.status === "active",
  meta: { resourceType: "User", created: u.link.created, lastModified: u.link.changed },
});

export const groupResource = (g: ScimGroup, withMembers: boolean) => ({
  schemas: [GROUP_SCHEMA],
  id: g.id,
  displayName: g.displayName,
  ...(g.externalId !== undefined ? { externalId: g.externalId } : {}),
  ...(withMembers ? { members: g.members.map((value) => ({ value, type: "User" })) } : {}),
  meta: { resourceType: "Group", created: g.created, lastModified: g.changed },
});

const intParam = (v: string | null, fallback: number, min: number, max: number): number => {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isNaN(n) ? fallback : Math.min(max, Math.max(min, n));
};

/** A ListResponse page: `startIndex` is 1-based (default 1), `count` defaults to 100 and is at most 200. */
export function listResponse(items: readonly unknown[], startIndex: string | null, count: string | null) {
  const start = intParam(startIndex, 1, 1, Number.MAX_SAFE_INTEGER);
  const page = items.slice(start - 1, start - 1 + intParam(count, 100, 0, 200));
  return { schemas: [LIST_SCHEMA], totalResults: items.length, startIndex: start, itemsPerPage: page.length, Resources: page };
}

// ---- answers -----------------------------------------------------------------------------------------

function scimSend(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/scim+json", "cache-control": "no-store", ...headers });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

function problemOf(ctx: ApiContext, e: unknown): ScimError {
  if (e instanceof ScimError) return e;
  if (e instanceof ScimStoreError) {
    if (e.code === "conflict") return new ScimError(409, "the resource conflicts with an existing one", "uniqueness");
    if (e.code === "not-found") return notFound();
    return bad(e.code === "full" ? "full" : "invalidValue", e.code === "full" ? "the directory data is full" : "a value is not valid");
  }
  if (e instanceof UserError) return e.code === "not-found" ? notFound() : bad("invalidValue", "the change is not allowed");
  if (e instanceof HttpError) {
    if (e.status === 413) return new ScimError(413, "the body is too large", "tooLarge", { connection: "close" });
    return bad("invalidSyntax", "the request cannot be read");
  }
  if (e instanceof StoreError) {
    ctx.diagLog?.(`scim: ${basename(e.file)} ${e.kind}`);
    return new ScimError(503, "the data is not available now; try again later", undefined, { "retry-after": "5" });
  }
  ctx.diagLog?.(`scim: unexpected ${e instanceof Error ? e.name : "error"}`);
  return new ScimError(500, "the request could not be made");
}

const limiters = new WeakMap<object, WindowLimiter>();

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/(?:scim\+)?json(?:;|\s|$)/i.test(req.headers["content-type"] ?? "")) throw new ScimError(415, "expected application/scim+json");
  const declared = Number.parseInt(req.headers["content-length"] ?? "", 10);
  if (!Number.isNaN(declared) && declared > MAX_BODY) throw new HttpError(413, "too large");
  const raw = await readRawBody(req, MAX_BODY);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw bad("invalidSyntax", "the body is not valid JSON");
  }
  const body = obj(parsed);
  if (!body) throw bad("invalidSyntax", "the body must be a JSON object");
  return body;
}

// ---- the work ----------------------------------------------------------------------------------------

/**
 * After the status of an account was set: the watchers look again, and the work of a blocked account stops, as after the block of an
 * admin. When this never runs (a crash, a failed audit line), the sweep takes the stop-work request that was saved with the block.
 */
function tellServer(ctx: ApiContext, id: string): void {
  ctx.watchers.sync();
  const u = getUser(id);
  if (u?.status !== "blocked") return;
  if (u.stopWork !== undefined) cancelAccountNow(ctx.scheduler, ctx.diagLog, id, "blocked", true);
  // no request to take: an admin's block, or the directory asks again. The work stops all the same.
  else ctx.scheduler.cancelAccount(id, { stopWork: true });
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
function must<T>(v: T | undefined): T {
  if (v === undefined) throw notFound();
  return v;
}

/** The external id of a body: the account id, which cannot change. */
function checkExternal(f: UserFields, id: string): void {
  if (f.externalId !== undefined && !same(f.externalId, id)) throw new ScimError(400, "externalId cannot be changed", "mutability");
}

async function userCall(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, method: string, id: string | undefined, q: URLSearchParams): Promise<void> {
  if (id === undefined) {
    if (method === "GET") {
      const filter = q.get("filter") ? parseScimFilter(q.get("filter") ?? "", ["userName", "externalId"]) : undefined;
      const users = listScimUsers().filter((u) => !filter || (filter.attr === "userName" ? same(u.link.userName, filter.value) : same(u.account.id, filter.value)));
      return scimSend(res, 200, listResponse(users.map(userResource), q.get("startIndex"), q.get("count")));
    }
    if (method !== "POST") throw notFound();
    const f = readUserBody(await readBody(req));
    if (f.userName === undefined || f.externalId === undefined || !isUuid(f.externalId)) throw bad("invalidValue", "userName and externalId (the identity provider's account id) are needed");
    const name = accountName(f, true);
    if (name === undefined) throw bad("invalidValue", "a name is needed");
    const made = createScimUser({ id: f.externalId.toLowerCase(), userName: f.userName, name, active: f.active ?? true });
    // an account that was here before may have work to stop, or watchers that may run again
    if (!made.created) tellServer(ctx, made.user.account.id);
    return scimSend(res, 201, userResource(must(getScimUser(made.user.account.id))));
  }
  must(getScimUser(id));
  if (method === "GET") return scimSend(res, 200, userResource(must(getScimUser(id))));
  if (method === "DELETE") {
    // two steps, each whole: a delete cut off between them leaves a blocked user that the retry unlinks
    updateScimUser(id, { active: false });
    tellServer(ctx, id);
    unlinkScimUser(id);
    return scimSend(res, 204);
  }
  if (method !== "PUT" && method !== "PATCH") throw notFound();
  const body = await readBody(req);
  const f = method === "PUT" ? readUserBody(body) : userPatch(body);
  if (method === "PUT" && f.userName === undefined) throw bad("invalidValue", "userName is needed");
  checkExternal(f, id);
  const name = accountName(f, false);
  const done = updateScimUser(id, { ...(f.userName !== undefined ? { userName: f.userName } : {}), ...(name !== undefined ? { name } : {}), ...(f.active !== undefined ? { active: f.active } : {}) });
  if (done.restatus || f.active === false) tellServer(ctx, id);
  scimSend(res, 200, userResource(must(getScimUser(id))));
}

function groupCall(req: IncomingMessage, res: ServerResponse, method: string, id: string | undefined, q: URLSearchParams): Promise<void> {
  const withMembers = !(q.get("excludedAttributes") ?? "").split(",").some((a) => a.trim().toLowerCase() === "members");
  return (async () => {
    if (id === undefined) {
      if (method === "GET") {
        const filter = q.get("filter") ? parseScimFilter(q.get("filter") ?? "", ["displayName", "externalId"]) : undefined;
        const groups = listScimGroups().filter((g) => !filter || same(filter.attr === "displayName" ? g.displayName : (g.externalId ?? ""), filter.value));
        return scimSend(res, 200, listResponse(groups.map((g) => groupResource(g, withMembers)), q.get("startIndex"), q.get("count")));
      }
      if (method !== "POST") throw notFound();
      const f = readGroupBody(await readBody(req));
      if (f.displayName === undefined) throw bad("invalidValue", "displayName is needed");
      const made = createScimGroup({ displayName: f.displayName, ...(f.externalId !== undefined ? { externalId: f.externalId } : {}), members: f.members ?? [] });
      return scimSend(res, 201, groupResource(made, withMembers));
    }
    const cur = must(getScimGroup(id));
    if (method === "GET") return scimSend(res, 200, groupResource(cur, withMembers));
    if (method === "DELETE") {
      deleteScimGroup(id);
      return scimSend(res, 204);
    }
    if (method !== "PUT" && method !== "PATCH") throw notFound();
    const body = await readBody(req);
    if (method === "PUT") {
      const f = readGroupBody(body);
      if (f.displayName === undefined) throw bad("invalidValue", "displayName is needed");
      const next = { displayName: f.displayName, members: f.members ?? [], ...(f.externalId !== undefined ? { externalId: f.externalId } : {}) };
      return scimSend(res, 200, groupResource(updateScimGroup(id, next), withMembers));
    }
    // the group is read and changed under one lock, after the body arrived: two patches at once cannot undo each other
    const done = updateScimGroup(id, (now) => ({ ...applyGroupPatch(now, body), ...(now.externalId !== undefined ? { externalId: now.externalId } : {}) }));
    scimSend(res, 200, groupResource(done, withMembers));
  })();
}

async function handle(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, seg: string[], method: string): Promise<void> {
  // HTTPS or this computer only, also when `allow_insecure_http` lets other computers in over plain HTTP
  const acc = requestAccess(req, ctx.config().server, ctx.opts.port);
  if (acc.refusal || !(acc.local || acc.https)) throw new ScimError(403, "SCIM needs HTTPS");
  const now = (ctx.opts.signInClock ?? Date.now)();
  let limiter = limiters.get(ctx);
  if (!limiter) limiters.set(ctx, (limiter = new WindowLimiter(PER_CLIENT, WINDOW_MS)));
  const taken = limiter.take(clientAddress(req.socket.remoteAddress ?? "unknown", req.headers["x-forwarded-for"], localGateway()), now);
  if (!taken.ok) throw new ScimError(429, "too many requests; try again in a moment", undefined, { "retry-after": String(taken.retryAfterS) });
  if (homeMoved()) throw new ScimError(503, "the data folder moved; the Foundry must be restarted");
  if (method !== "GET" && retiredState(process.env.FACTORY_HOME ?? factoryHome())) throw new ScimError(409, "this Foundry is retired");
  const token = /^Bearer (scf_scim_\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  if (token === undefined || !scimTokenFits(token)) throw new ScimError(401, UNAUTHORIZED, undefined, { "www-authenticate": "Bearer" });

  const kind = seg[2];
  const id = seg[3];
  if (seg.length > 4 || (kind !== "Users" && kind !== "Groups") || (id !== undefined && !isUuid(id))) throw notFound();
  const q = new URL(req.url ?? "/", "http://x").searchParams;
  if (kind === "Users") await userCall(ctx, req, res, method, id?.toLowerCase(), q);
  else await groupCall(req, res, method, id?.toLowerCase(), q);
}

/** `/api/scim/v2/…`: no session, a SCIM token. Returns false for any other path. Every failure is a SCIM Error with fixed text. */
export async function scimRoute(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, seg: string[], method: string): Promise<boolean> {
  if (seg[0] !== "scim" || seg[1] !== "v2") return false;
  try {
    await handle(ctx, req, res, seg, method);
  } catch (e) {
    const p = problemOf(ctx, e);
    scimSend(res, p.status, { schemas: [ERROR_SCHEMA], status: String(p.status), ...(p.scimType !== undefined ? { scimType: p.scimType } : {}), detail: p.message }, p.headers);
  }
  return true;
}
