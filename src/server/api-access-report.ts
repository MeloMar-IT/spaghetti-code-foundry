import { basename } from "node:path";
import { ACCESS_CSV_HEADER, accessCsvRows, buildAccessReport, type AccessLookups, type AccessReport } from "../auth/access-report.js";
import { localRepoName } from "../auth/local-name.js";
import { githubKey, githubNameOf } from "../auth/repo-url.js";
import { listAllRepos } from "../auth/repos.js";
import { StoreError } from "../auth/store.js";
import { listUsers } from "../auth/users.js";
import { DEFAULT_WORKSPACE } from "../workspaces/index.js";
import { validWorkspaceId } from "../workspaces/list.js";
import { HttpError, send, sendCsv } from "./http.js";
import type { ApiContext, Route } from "./server.js";
import { accountWorkspaces } from "./workspace-scope.js";

const INTERNAL = "the access report is not working; see the server log";

/** An error is logged (file and kind, never a path or value) and answered with a plain 500. */
function fail(ctx: Pick<ApiContext, "diagLog">, e: unknown): never {
  if (e instanceof HttpError) throw e;
  const log = ctx.diagLog;
  if (e instanceof StoreError) log?.(`access-report: ${basename(e.file)} ${e.kind}`);
  else log?.(`access-report: unexpected ${e instanceof Error ? e.name : "error"}`);
  throw new HttpError(500, INTERNAL);
}

/** The format of an export. Strict: only `format`, given once, `csv` (the default) or `json`; no message holds the given value. */
export function exportFormat(req: { url?: string }): "csv" | "json" {
  const q = new URL(req.url ?? "/", "http://x").searchParams;
  for (const k of new Set(q.keys())) if (k !== "format") throw new HttpError(400, "the only parameter is format");
  if (q.getAll("format").length > 1) throw new HttpError(400, '"format" is given more than once');
  const f = q.get("format");
  if (f === null || f === "csv") return "csv";
  if (f === "json") return "json";
  throw new HttpError(400, '"format" must be csv or json');
}

/** The report from the stores. */
export function readAccessReport(groupRows: Parameters<typeof buildAccessReport>[1]): AccessReport {
  const users = listUsers();
  const byId = new Map(users.map((u) => [u.id, u] as const));
  const repos = new Map(listAllRepos().map((r) => [r.id, r] as const));
  const look: AccessLookups = {
    workspacesOf: (u) => accountWorkspaces(u.id, byId.get(u.id)),
    repo(id) {
      const rec = repos.get(id);
      if (!rec) return undefined;
      return { name: rec.method === "local" ? localRepoName(rec) : (githubNameOf(rec.url) ?? ""), workspace: validWorkspaceId(rec.workspace) ? rec.workspace : DEFAULT_WORKSPACE, owner: rec.owner };
    },
    ownRepoId(userId, name) {
      const key = githubKey(name);
      for (const r of repos.values()) if (r.owner === userId && githubKey(githubNameOf(r.url) ?? "") === key) return r.id;
      return undefined;
    },
  };
  return buildAccessReport(users, groupRows, look);
}

export interface ExportDeps {
  read(): AccessReport;
  diagLog?: (msg: string) => void;
}

/** The answer of `GET access-report/export`, with its reads passed in (so a failure can be tested without a server). */
export async function exportAccessReport(deps: ExportDeps, req: { url?: string }, res: Parameters<typeof send>[0]): Promise<void> {
  const format = exportFormat(req);
  try {
    const report = deps.read();
    if (format === "json") {
      res.setHeader("content-disposition", 'attachment; filename="access-report.json"');
      send(res, 200, report);
      return;
    }
    const rows = accessCsvRows(report);
    await sendCsv(res, "access-report.csv", ACCESS_CSV_HEADER, (async function* () {
      yield* rows;
    })());
  } catch (e) {
    fail(deps, e);
  }
}

/** The access report API, for admins (the permission table decides who gets here). */
export const accessReportRoutes: Route = async (ctx, req, res, seg, method) => {
  if (seg[0] !== "access-report" || method !== "GET") return false;
  const exporting = seg.length === 2 && seg[1] === "export";
  if (seg.length !== 1 && !exporting) return false;
  const read = () => readAccessReport(ctx.config().identity.group_roles);
  if (exporting) {
    await exportAccessReport({ read, diagLog: ctx.diagLog }, req, res);
    return true;
  }
  try {
    send(res, 200, read());
  } catch (e) {
    fail(ctx, e);
  }
  return true;
};
