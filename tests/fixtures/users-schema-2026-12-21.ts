// FROZEN ON PURPOSE. Do not update this file to follow src/auth/users.ts.
// It is a copy of the users.json schema of release-2026-12-21 (the last release before grants, #1702), taken from
// `git show release-2026-12-21:src/auth/users.ts` (with ViewSchema from src/auth/views.ts and WORKSPACE_ID_RE from
// src/workspaces/list.ts). It stands for the older reader: a file this schema rejects cannot be read after a rollback.
import { z } from "zod";

const ViewSchema = z.enum(["simple", "advanced", "admin"]);
const WORKSPACE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SERVICE_EMAIL_DOMAIN = "service.invalid";
const EMAIL_RE = /^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const N = 32768;
const R = 8;
const P = 3;
const KEY_BYTES = 64;
const SALT_BYTES = 16;
const PARAMS = `N=${N},r=${R},p=${P}`;

function parseHash(hash: string): { salt: Buffer; key: Buffer } | undefined {
  const parts = hash.split("$");
  if (parts.length !== 4 || parts[0] !== "scrypt" || parts[1] !== PARAMS) return undefined;
  const salt = Buffer.from(parts[2]!, "base64");
  const key = Buffer.from(parts[3]!, "base64");
  if (salt.length !== SALT_BYTES || key.length !== KEY_BYTES) return undefined;
  if (salt.toString("base64") !== parts[2] || key.toString("base64") !== parts[3]) return undefined;
  return { salt, key };
}

const UserSchema = z
  .object({
    id: z.uuid(),
    name: z.string().refine((s) => s === s.trim() && s.length >= 1 && s.length <= 100 && !CONTROL.test(s)),
    email: z.string().refine((s) => s === s.trim().toLowerCase() && s.length <= 254 && EMAIL_RE.test(s)),
    role: z.enum(["admin", "user"]),
    status: z.enum(["active", "blocked"]),
    passwordHash: z.string().refine((s) => parseHash(s) !== undefined).optional(),
    passwordLink: z.object({ id: z.string().regex(/^[0-9a-f]{64}$/), expires: z.iso.datetime() }).strict().optional(),
    created: z.iso.datetime(),
    lastSignIn: z.iso.datetime().nullable(),
    stopWork: z.uuid().optional(),
    view: ViewSchema.optional(),
    source: z.literal("provider").optional(),
    workspace: z.string().regex(WORKSPACE_ID_RE).optional(),
    breakGlass: z.literal(true).optional(),
    kind: z.literal("service").optional(),
    scope: z.array(z.string().min(1).max(210)).max(200).optional(),
    token: z.object({ id: z.string().regex(/^[0-9a-f]{64}$/), created: z.iso.datetime(), used: z.iso.datetime().optional(), revoked: z.iso.datetime().optional() }).strict().optional(),
    actsFor: z.uuid().optional(),
    metricsSharing: z.object({ answer: z.enum(["yes", "no"]), changed: z.iso.datetime() }).strict().optional(),
  })
  .strict();

function accountProblem(u: z.infer<typeof UserSchema>): string | undefined {
  if (u.kind === "service") {
    if (u.role !== "user") return "service with a role";
    if (u.passwordHash !== undefined || u.passwordLink || u.source !== undefined || u.workspace !== undefined || u.breakGlass || u.view !== undefined || u.metricsSharing !== undefined) return "service with person fields";
    if (u.scope === undefined) return "service without scope";
    if (u.email !== `${u.id}@${SERVICE_EMAIL_DOMAIN}`) return "service with a wrong e-mail";
    return undefined;
  }
  return u.scope !== undefined || u.token !== undefined || u.actsFor !== undefined ? "person with service fields" : undefined;
}

export const OldUsersFileSchema = z
  .object({ version: z.literal(1), users: z.array(UserSchema) })
  .strict()
  .superRefine((f, ctx) => {
    const ids = new Set<string>();
    const emails = new Set<string>();
    const links = new Set<string>();
    let marks = 0;
    f.users.forEach((u, i) => {
      if (u.breakGlass && u.source === "provider") ctx.addIssue({ code: "custom", message: "break-glass on provider", path: ["users", i, "breakGlass"] });
      if (u.breakGlass && ++marks > 1) ctx.addIssue({ code: "custom", message: "second break-glass", path: ["users", i, "breakGlass"] });
      if (u.passwordHash !== undefined && u.passwordLink) ctx.addIssue({ code: "custom", message: "hash and link", path: ["users", i, "passwordLink"] });
      if (u.source === "provider" && (u.passwordHash !== undefined || u.passwordLink)) ctx.addIssue({ code: "custom", message: "provider with password", path: ["users", i, "source"] });
      if (u.workspace !== undefined && u.source !== "provider") ctx.addIssue({ code: "custom", message: "workspace without provider", path: ["users", i, "workspace"] });
      if (u.passwordLink) {
        if (links.has(u.passwordLink.id)) ctx.addIssue({ code: "custom", message: "duplicate", path: ["users", i, "passwordLink", "id"] });
        links.add(u.passwordLink.id);
      }
      const problem = accountProblem(u);
      if (problem) ctx.addIssue({ code: "custom", message: problem, path: ["users", i, "kind"] });
      if (ids.has(u.id)) ctx.addIssue({ code: "custom", message: "duplicate", path: ["users", i, "id"] });
      if (emails.has(u.email)) ctx.addIssue({ code: "custom", message: "duplicate", path: ["users", i, "email"] });
      ids.add(u.id);
      emails.add(u.email);
    });
  });

/** The account keys the older version knows. */
export const OLD_ACCOUNT_FIELDS: readonly string[] = Object.keys(UserSchema.shape);
