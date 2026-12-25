import { findPersonId } from "../auth/lookup.js";
import { AuditPendingError, PERMISSIONS, PERMISSION_NOTES, RoleError, createRole, deleteRole, listRoles, setGrants, updateRole, type RoleErrorCode } from "../auth/roles.js";
import { listUsers } from "../auth/users.js";
import { failUsers, refuseSlashInPath } from "./api-users.js";
import { HttpError, readJson, send } from "./http.js";
import type { ApiContext, Route } from "./server.js";

const STATUS: Record<RoleErrorCode, number> = {
  "bad-name": 400, "bad-permissions": 400, "bad-grant": 400, "not-found": 404,
  exists: 409, "built-in": 409, "in-use": 409, "admin-account": 409, "service-account": 409, "group-account": 409,
};

/**
 * The answer for an error of the role store that is not a fault of the server: a bad request is a 4xx, and a change that was
 * made while its audit line is still pending says so (500, with the text of the error). undefined for anything else.
 */
export function roleHttpError(e: unknown): HttpError | undefined {
  if (e instanceof RoleError) return new HttpError(STATUS[e.code], e.message);
  if (e instanceof AuditPendingError) return new HttpError(500, e.message);
  return undefined;
}

/** Runs role-store code (see roleHttpError); anything else is logged in fixed words and answered with a plain 500. */
function guarded<T>(ctx: ApiContext, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    const known = roleHttpError(e);
    if (known) throw known;
    return failUsers(ctx, e);
  }
}

/** The role name of the path: the server decoded it already; a slash in it cannot be a role name. */
function nameOf(req: { url?: string }, seg: string[]): string {
  refuseSlashInPath(req);
  return seg[1] ?? "";
}

/**
 * Roles and grants (#1702), for admins (the permission table decides who gets here):
 * GET/POST roles, PUT/DELETE roles/:name, and PUT users/:id/grants (which `userRoutes` leaves alone).
 */
export const roleRoutes: Route = async (ctx, req, res, seg, method, caller) => {
  const by = caller.id;

  if (seg[0] === "users" && seg.length === 3 && seg[2] === "grants" && method === "PUT") {
    refuseSlashInPath(req);
    const id = guarded(ctx, () => findPersonId(seg[1] ?? "", listUsers()));
    const body = await readJson(req);
    const grants = guarded(ctx, () => setGrants(id, body.grants, { by }));
    return send(res, 200, { userId: id, grants }), true;
  }

  if (seg[0] !== "roles") return false;

  if (seg.length === 1 && method === "GET") {
    const roles = guarded(ctx, () => listRoles());
    const grants = guarded(ctx, () => listUsers().flatMap((u) => (u.grants?.length ? [{ userId: u.id, email: u.email, grants: u.grants }] : [])));
    return send(res, 200, { permissions: PERMISSIONS.map((name) => ({ name, note: PERMISSION_NOTES[name] })), roles, grants }), true;
  }

  if (seg.length === 1 && method === "POST") {
    const body = await readJson(req);
    const role = guarded(ctx, () => createRole(body.name, body.permissions, { by }));
    return send(res, 201, { role }), true;
  }

  if (seg.length === 2 && method === "PUT") {
    const name = nameOf(req, seg);
    const body = await readJson(req);
    const r = guarded(ctx, () => updateRole(name, body.permissions, { by }));
    return send(res, 200, { role: r.role }), true;
  }

  if (seg.length === 2 && method === "DELETE") {
    const name = nameOf(req, seg);
    guarded(ctx, () => deleteRole(name, { by }));
    return send(res, 200, { ok: true }), true;
  }

  return false;
};
