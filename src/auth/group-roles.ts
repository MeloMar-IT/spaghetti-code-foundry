import { z } from "zod";
import { WORKSPACE_ID_RE } from "../workspaces/list.js";
import type { Grant } from "./users.js";

/**
 * Identity provider groups to roles (#1705). A pure module: it knows nothing about files. The caller passes in what it needs to
 * know (is this workspace known, does this role exist, which repository of the person is this) as lookups. It imports only zod,
 * workspaces/list.ts and a type, so identity.ts can use it without an import cycle. A group name is never put into a message.
 */

export const MAX_GROUPS = 200;
export const MAX_GROUP_ROLES = 200;
/** Must equal MAX_GRANTS of roles.ts (a test pins it). */
export const MAX_GROUP_GRANTS = 20;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** A group name as an identity provider gives it: 1 to 256 characters, trimmed, without control characters. */
export const GroupNameSchema = z.string().min(1).max(256).refine((s) => s === s.trim() && !CONTROL.test(s));

const ROLE_RE = /^[a-z][a-z0-9-]{0,39}$/;
const REPO_RE = /^[a-z0-9][a-z0-9_.-]{0,99}\/[a-z0-9_.-]{1,100}$/;

/** One row: a group, the role it gives, and where. `admin` names no place; any other role names exactly one (a workspace or a repository). */
export const GroupRoleSchema = z
  .object({
    group: GroupNameSchema,
    role: z.string().regex(ROLE_RE),
    workspace: z.string().regex(WORKSPACE_ID_RE).optional(),
    repo: z.string().regex(REPO_RE).optional(),
  })
  .strict()
  .superRefine((r, ctx) => {
    const places = (r.workspace !== undefined ? 1 : 0) + (r.repo !== undefined ? 1 : 0);
    if (r.role === "admin") {
      if (places > 0) ctx.addIssue({ code: "custom", message: "an admin row names no workspace or repository", path: ["role"] });
    } else if (places !== 1) {
      ctx.addIssue({ code: "custom", message: "a row names exactly one place: a workspace or a repository", path: ["workspace"] });
    }
  });

export type GroupRole = z.infer<typeof GroupRoleSchema>;

const rowKey = (r: GroupRole): string => JSON.stringify([r.group, r.role, r.workspace ?? null, r.repo ?? null]);

export const GroupRoleListSchema = z
  .array(GroupRoleSchema)
  .max(MAX_GROUP_ROLES)
  .refine((l) => new Set(l.map(rowKey)).size === l.length, "names the same row twice");

/** What the caller knows. A lookup that throws makes the caller answer with an error. */
export interface GroupLookups {
  knownWorkspace(id: string): boolean;
  knownRole(name: string): boolean;
  /** The person's own record of a repository (`owner/name`), or undefined. */
  ownRepo(name: string): { id: string; workspace: string } | undefined;
}

export type GroupAccess =
  | { kind: "none" }
  | { kind: "too-many" }
  | { kind: "ok"; role: "admin" | "user"; grants: Grant[]; workspaces: string[] };

const grantKey = (g: Grant): string => `${g.role}|${"repo" in g ? `repo:${g.repo}` : `workspace:${g.workspace}`}`;

/**
 * What the groups give. Any matching admin row makes an admin. Otherwise a user with one grant for each matching row whose place
 * and role are known, and the workspaces of those places. Nothing that counts (no grant, or no workspace) is `none`.
 */
export function accessFromGroups(groups: readonly string[], rows: readonly GroupRole[], look: GroupLookups): GroupAccess {
  const mine = new Set(groups);
  const matching = rows.filter((r) => mine.has(r.group));
  if (matching.some((r) => r.role === "admin")) return { kind: "ok", role: "admin", grants: [], workspaces: [] };
  const grants = new Map<string, Grant>();
  const workspaces: string[] = [];
  const addWorkspace = (id: string): void => {
    if (!workspaces.includes(id)) workspaces.push(id);
  };
  for (const r of matching) {
    if (!look.knownRole(r.role)) continue;
    if (r.workspace !== undefined) {
      if (!look.knownWorkspace(r.workspace)) continue;
      const g: Grant = { role: r.role, workspace: r.workspace };
      grants.set(grantKey(g), g);
      addWorkspace(r.workspace);
    } else if (r.repo !== undefined) {
      const rec = look.ownRepo(r.repo);
      if (!rec || !look.knownWorkspace(rec.workspace)) continue;
      const g: Grant = { role: r.role, repo: rec.id };
      grants.set(grantKey(g), g);
      addWorkspace(rec.workspace);
    }
  }
  if (grants.size > MAX_GROUP_GRANTS) return { kind: "too-many" };
  if (grants.size === 0 || workspaces.length === 0) return { kind: "none" };
  return { kind: "ok", role: "user", grants: [...grants.values()], workspaces };
}

/** The grants as the audit detail shows them: role and place, never a group name. */
export const groupGrantsText = (grants: readonly Grant[]): string =>
  grants.length ? grants.map((g) => `${g.role}@${"repo" in g ? `repo:${g.repo}` : `workspace:${g.workspace}`}`).join(", ") : "none";
