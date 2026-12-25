import type { GroupRole } from "./group-roles.js";
import { isService, tokenState, type TokenState } from "./service-accounts.js";
import type { Grant, User } from "./users.js";

/**
 * The access report (#1712): who holds which role, where, and where that right comes from. A pure module: it reads no file; the
 * caller passes the accounts, the group rows and lookups. Every field is picked one by one, so no secret of a record can leak.
 */

/** Where a right comes from. `scim` is kept for the SCIM part of #1631: no account is given it yet. */
export const ACCESS_SOURCES = ["local", "group", "provider", "scim"] as const;
export type AccessSource = (typeof ACCESS_SOURCES)[number];
export type AccessPlace = "everywhere" | "workspace" | "repository";

/** Read by every consumer of the report, next to the data: what the group names mean. */
export const ACCESS_NOTE =
  "possibleGroups are the groups whose rows of identity.group_roles match this grant under the mapping as it is now; the person may not have been in them. " +
  "Grants reflect the person's last identity refresh (sign-in). reachable is false for a stored grant the account cannot use now: a workspace it is not in, or a repository it does not own.";

export interface AccessAssignment {
  role: string;
  place: AccessPlace;
  workspace?: string;
  repoId?: string;
  repo?: string;
  source: AccessSource;
  /** Groups whose rows match this grant under the current mapping (see ACCESS_NOTE). Only for source `group`. */
  possibleGroups?: string[];
  /** False for a hand-set grant that waits while the groups decide. */
  active: boolean;
  /** True when the account's workspaces reach the place now, by the server's own rule; a waiting grant is never reachable. */
  reachable: boolean;
}

export interface AccessAccount {
  id: string;
  name: string;
  email?: string;
  kind: "person" | "service";
  signIn: "password" | "identity-provider" | "token";
  status: "active" | "blocked";
  lastSignIn: string | null;
  assignments: AccessAssignment[];
  scope?: string[];
  actsFor?: { id: string; name: string };
  token?: TokenState;
}

export interface AccessReport {
  generated: string;
  sources: readonly AccessSource[];
  note: string;
  accounts: AccessAccount[];
}

export interface AccessLookups {
  /** The workspaces of an account (the same rule the server enforces). */
  workspacesOf(u: User): Iterable<string>;
  /** A repository record by id: its name, workspace and owner; undefined when it is gone. */
  repo(id: string): { name: string; workspace: string; owner: string } | undefined;
  /** The id of the account's own record of a repository (`owner/name`), or undefined. */
  ownRepoId(userId: string, name: string): string | undefined;
}

export const GONE_ACCOUNT = "deleted user";

const PLACE_ORDER: Record<AccessPlace, number> = { everywhere: 0, workspace: 1, repository: 2 };
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const names = (rows: readonly GroupRole[]): string[] => [...new Set(rows.map((r) => r.group))].sort(cmp);

/** The names of the groups whose row matches this grant under the current mapping. */
function possibleGroupsFor(g: Grant, userId: string, rows: readonly GroupRole[], look: AccessLookups): string[] {
  if ("repo" in g) return names(rows.filter((r) => r.role === g.role && r.repo !== undefined && look.ownRepoId(userId, r.repo) === g.repo));
  return names(rows.filter((r) => r.role === g.role && r.workspace === g.workspace));
}

function compareAssignments(a: AccessAssignment, b: AccessAssignment): number {
  return (
    PLACE_ORDER[a.place] - PLACE_ORDER[b.place] ||
    cmp(a.workspace ?? "", b.workspace ?? "") ||
    cmp(a.repo ?? "", b.repo ?? "") ||
    cmp(a.repoId ?? "", b.repoId ?? "") ||
    cmp(a.role, b.role) ||
    Number(b.active) - Number(a.active)
  );
}

function grantAssignment(
  g: Grant,
  source: AccessSource,
  active: boolean,
  userId: string,
  rows: readonly GroupRole[],
  look: AccessLookups,
  reach: ReadonlySet<string>,
): AccessAssignment {
  const groups = source === "group" ? { possibleGroups: possibleGroupsFor(g, userId, rows, look) } : {};
  if ("repo" in g) {
    const rec = look.repo(g.repo);
    // a repository grant reaches only the account's own record: after a transfer the old owner's grant stays stored but reaches nothing
    const reachable = active && rec !== undefined && rec.owner === userId && reach.has(rec.workspace);
    return { role: g.role, place: "repository", ...(rec ? { workspace: rec.workspace } : {}), repoId: g.repo, repo: rec?.name ?? "", source, ...groups, active, reachable };
  }
  return { role: g.role, place: "workspace", workspace: g.workspace, source, ...groups, active, reachable: active && reach.has(g.workspace) };
}

function assignmentsOf(u: User, rows: readonly GroupRole[], look: AccessLookups): AccessAssignment[] {
  const provider = u.source === "provider";
  const own: AccessSource = provider ? "provider" : "local";
  if (u.role === "admin") {
    if (u.groupAccess) return [{ role: "admin", place: "everywhere", source: "group", possibleGroups: names(rows.filter((r) => r.role === "admin")), active: true, reachable: true }];
    return [{ role: "admin", place: "everywhere", source: own, active: true, reachable: true }];
  }
  const reach = new Set(look.workspacesOf(u));
  const out: AccessAssignment[] = [];
  const grants = u.grants ?? [];
  const source: AccessSource = u.groupAccess ? "group" : "local";
  for (const g of grants) out.push(grantAssignment(g, source, true, u.id, rows, look, reach));
  if (u.groupAccess) {
    // the groups decide: no built-in fallback, and the hand-set grants wait
    for (const g of u.handGrants ?? []) out.push(grantAssignment(g, "local", false, u.id, rows, look, reach));
  } else {
    const covered = new Set(grants.flatMap((g) => ("repo" in g ? [] : [g.workspace])));
    for (const ws of reach) if (!covered.has(ws)) out.push({ role: "user", place: "workspace", workspace: ws, source: own, active: true, reachable: true });
  }
  return out.sort(compareAssignments);
}

/** The report for these accounts. `now` is for the state of a service token. */
export function buildAccessReport(users: readonly User[], groupRows: readonly GroupRole[], look: AccessLookups, now: Date = new Date()): AccessReport {
  const people = new Map(users.map((u) => [u.id, u.name] as const));
  const accounts = users.map((u): AccessAccount => {
    const base = { id: u.id, name: u.name, status: u.status, lastSignIn: u.lastSignIn };
    if (isService(u)) {
      const acts = u.actsFor;
      return {
        ...base,
        kind: "service",
        signIn: "token",
        assignments: [],
        scope: [...u.scope],
        ...(acts !== undefined ? { actsFor: { id: acts, name: people.get(acts) ?? GONE_ACCOUNT } } : {}),
        token: tokenState(u, now.getTime()),
      };
    }
    const provider = u.source === "provider";
    return {
      ...base,
      ...(provider ? {} : { email: u.email }),
      kind: "person",
      signIn: provider ? "identity-provider" : "password",
      assignments: assignmentsOf(u, groupRows, look),
    };
  });
  accounts.sort((a, b) => cmp(a.name, b.name) || cmp(a.id, b.id));
  return { generated: now.toISOString(), sources: ACCESS_SOURCES, note: ACCESS_NOTE, accounts };
}

const ACCOUNT_COLUMNS = ["account_id", "account_name", "email", "kind", "sign_in", "status", "last_sign_in"];
const ASSIGNMENT_COLUMNS = ["role", "place", "workspace", "repo_id", "repo", "source", "possible_groups", "active", "reachable", "scope", "acts_for"];

export const ACCESS_CSV_HEADER: string[] = [...ACCOUNT_COLUMNS, ...ASSIGNMENT_COLUMNS];

/** One CSV line: the account's cells, then the cells named by the header; the others are empty. */
const csvLine = (head: string[], cells: Record<string, string>): string[] => [...head, ...ASSIGNMENT_COLUMNS.map((c) => cells[c] ?? "")];

/** The CSV lines: one per assignment; an account without any still has one (place `scope` for a service account, else `none`). */
export function accessCsvRows(report: AccessReport): string[][] {
  const out: string[][] = [];
  for (const a of report.accounts) {
    const head = [a.id, a.name, a.email ?? "", a.kind, a.signIn, a.status, a.lastSignIn ?? ""];
    if (a.assignments.length === 0) {
      const service = a.kind === "service";
      out.push(csvLine(head, { place: service ? "scope" : "none", scope: service ? (a.scope ?? []).join("; ") : "", acts_for: a.actsFor?.name ?? "" }));
      continue;
    }
    for (const s of a.assignments) {
      out.push(
        csvLine(head, {
          role: s.role,
          place: s.place,
          workspace: s.workspace ?? "",
          repo_id: s.repoId ?? "",
          repo: s.repo ?? "",
          source: s.source,
          possible_groups: (s.possibleGroups ?? []).join("; "),
          active: s.active ? "yes" : "no",
          reachable: s.reachable ? "yes" : "no",
        }),
      );
    }
  }
  return out;
}
