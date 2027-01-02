// FROZEN ON PURPOSE. Do not update this file to follow src/auth/audit.ts.
// It is a copy of the audit line schema (AuditEntrySchema) before audit ids (#2132): the Base, EventSchema and
// AuditEntrySchema of the base commit (`git show HEAD:src/auth/audit.ts`), with the action lists the same. It stands for
// the older reader: a line this schema rejects is skipped by that version. Any new key on a line (such as `id`) makes it skip the line.
import { z } from "zod";

const Role = z.enum(["admin", "user"]);
const SCIM_ACTOR = "scim";
const Base = { time: z.iso.datetime(), by: z.union([z.literal("cli"), z.literal(SCIM_ACTOR), z.uuid()]), userId: z.uuid() };
const ACCOUNT_ACTIONS = ["create", "password", "link", "edit", "unblock", "delete", "reset"] as const;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const short = (max: number) => z.string().refine((s) => s.length >= 1 && s.length <= max && s === s.trim() && !CONTROL.test(s));
const EventSchema = z
  .object({
    time: z.iso.datetime(),
    by: z.union([z.literal("cli"), z.literal("anonymous"), z.literal("monitor"), z.literal(SCIM_ACTOR), z.uuid()]),
    action: z.string().min(1).max(40),
    result: z.enum(["ok", "failed"]),
    userId: z.uuid().optional(),
    target: short(255).optional(),
    detail: short(2000).optional(),
  })
  .strict()
  .refine((e) => (e.userId === undefined || e.target === undefined) && (e.detail === undefined || e.target !== undefined || (e.action === "ai-account-assign" && e.userId !== undefined)));

export const OldAuditEntrySchema = z.union([
  z.object({ ...Base, action: z.enum(ACCOUNT_ACTIONS) }).strict(),
  z.object({ ...Base, action: z.literal("block"), stopWork: z.boolean().optional() }).strict(),
  z.object({ ...Base, action: z.literal("role"), oldRole: Role, newRole: Role }).strict(),
  EventSchema,
]);
