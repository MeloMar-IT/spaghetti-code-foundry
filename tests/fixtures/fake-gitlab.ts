// A fake GitLab REST API (v4) as a `fetch` function: no network, no port. It answers only the routes the GitLab plugin uses.
// A wrong PRIVATE-TOKEN answers 401, a wrong origin fails like a network error, and a project path that is not URL-encoded
// answers 404 (as GitLab does), so a plugin that builds a wrong path fails its tests.

export interface FakeNote {
  id: number;
  body: string;
  system?: boolean;
  authorId: number;
  username: string;
  name: string;
  created_at: string;
}
export interface FakeIssue {
  iid: number;
  title: string;
  description?: string;
  labels: string[];
  state: "opened" | "closed";
  created_at?: string;
  notes?: FakeNote[];
}
export interface FakeJob {
  name: string;
  status: string;
  allow_failure?: boolean;
  web_url?: string;
}
export interface FakePipeline {
  id: number;
  ref: string;
  sha: string;
  jobs: FakeJob[];
}
export interface FakeMr {
  iid: number;
  source_branch: string;
  target_branch: string;
  title: string;
  description: string;
  state: "opened" | "closed" | "locked" | "merged";
  notes: FakeNote[];
  approvals: { id: number; username: string }[];
  merge_commit_sha?: string;
  /** The project the source branch lives in; another id than the project's own (1) is a fork. Default 1. */
  source_project_id?: number;
}
export interface FakeReleaseLink {
  id: number;
  name: string;
  url: string;
  link_type: string;
}
export interface FakeRelease {
  tag_name: string;
  description: string;
  released_at: string;
  created_at: string;
  links: FakeReleaseLink[];
}
export interface FakeRequest {
  method: string;
  url: string;
  pathname: string;
  headers: Record<string, string>;
  body: unknown;
  /** The raw bytes of a body that is not JSON (a file upload). */
  bytes?: Uint8Array;
  redirect: string | undefined;
}
export interface FakeGitlabOptions {
  origin: string;
  /** What the fake accepts as the PRIVATE-TOKEN. */
  token: string;
  /** The project path, as written (`group/sub/app`). */
  project: string;
  /** The id of the user the token belongs to. */
  userId?: number;
  issues?: FakeIssue[];
  /** The head sha of each branch. */
  branches?: Record<string, string>;
  pipelines?: FakePipeline[];
  mrs?: FakeMr[];
  /** Never answers until the signal aborts. */
  stall?: boolean;
  /** Answers 200 with a body that never ends until the signal aborts. */
  stallBody?: boolean;
  /** A write is applied, then the connection drops. */
  loseWriteResponse?: boolean;
  /** Answers that many bytes of filler instead of JSON. */
  hugeAnswer?: boolean;
  /** Answers this text instead of JSON. */
  rawAnswer?: string;
  /** The merge takes effect, but the answer has no valid state. */
  malformedMergeAnswer?: boolean;
  /** The default branch of the project. Default `main`. */
  defaultBranch?: string;
  releases?: FakeRelease[];
}

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
export const sha = (n: number) => n.toString(16).padStart(40, "0");

export function fakeGitlab(o: FakeGitlabOptions) {
  const requests: FakeRequest[] = [];
  const issues = o.issues ?? [];
  const mrs: FakeMr[] = o.mrs ?? [];
  const branches: Record<string, string> = o.branches ?? { main: sha(1), "feature/x": sha(2) };
  const pipelines = o.pipelines ?? [];
  const userId = o.userId ?? 7;
  const failures: number[] = [];
  const failOns: { method: string; match: string; status: number }[] = [];
  const releases: FakeRelease[] = o.releases ?? [];
  const tags = new Map<string, { commit: string; message: string }>();
  const packages = new Map<string, Uint8Array>();
  let nextLink = 1;
  const overrides: { match: string; body: unknown }[] = [];
  let failRead = false;
  let nextNote = 1000;
  let nextMerge = 0x5000;
  const when = (i: number) => new Date(Date.parse("2026-01-01T00:00:00.000Z") + i * 1000).toISOString();

  const issueShape = (i: FakeIssue) => ({ iid: i.iid, title: i.title, description: i.description ?? null, labels: i.labels, state: i.state, created_at: i.created_at ?? when(i.iid), updated_at: when(i.iid + 1) });
  const noteShape = (n: FakeNote) => ({ id: n.id, body: n.body, system: n.system === true, author: { id: n.authorId, username: n.username, name: n.name }, created_at: n.created_at });
  const mrShape = (m: FakeMr) => ({
    iid: m.iid,
    state: m.state,
    title: m.title,
    description: m.description,
    source_branch: m.source_branch,
    target_branch: m.target_branch,
    sha: branches[m.source_branch],
    project_id: 1,
    source_project_id: m.source_project_id ?? 1,
    web_url: `${o.origin}/${o.project}/-/merge_requests/${m.iid}`,
    ...(m.merge_commit_sha ? { merge_commit_sha: m.merge_commit_sha } : {}),
  });
  const linkShape = (l: FakeReleaseLink) => ({ id: l.id, name: l.name, url: l.url, direct_asset_url: l.url, link_type: l.link_type });
  const releaseShape = (r: FakeRelease) => ({
    tag_name: r.tag_name,
    name: r.tag_name,
    description: r.description === "" ? null : r.description,
    created_at: r.created_at,
    released_at: r.released_at,
    upcoming_release: Date.parse(r.released_at) > Date.now(),
    assets: { count: r.links.length, sources: [], links: r.links.map(linkShape) },
    _links: { self: `${o.origin}/${o.project}/-/releases/${encodeURIComponent(r.tag_name)}` },
  });
  // the commit graph: a commit and its parents; a commit that is not listed has none
  const parents = new Map<string, string[]>();
  const reach = (from: string): Set<string> => {
    const seen = new Set<string>();
    const todo = [from];
    for (let c = todo.pop(); c !== undefined; c = todo.pop()) {
      if (seen.has(c)) continue;
      seen.add(c);
      todo.push(...(parents.get(c) ?? []));
    }
    return seen;
  };
  const resolveRef = (ref: string): string | undefined => {
    if (ref in branches) return branches[ref];
    const known = new Set([...Object.values(branches), ...parents.keys(), ...[...parents.values()].flat()]);
    return known.has(ref) ? ref : undefined;
  };
  const page = <T>(list: T[], url: URL): T[] => {
    const per = Number.parseInt(url.searchParams.get("per_page") ?? "20", 10);
    const p = Number.parseInt(url.searchParams.get("page") ?? "1", 10);
    return list.slice((p - 1) * per, p * per);
  };
  const newNote = (body: string): FakeNote => ({ id: nextNote++, body, authorId: userId, username: "foundry", name: "Foundry", created_at: when(500 + nextNote) });

  const fetchFake = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init.method ?? "GET";
    const signal = init.signal ?? undefined;
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const bytes = init.body instanceof Uint8Array ? new Uint8Array(init.body) : undefined;
    requests.push({ method, url: url.href, pathname: url.pathname, headers, body, ...(bytes ? { bytes } : {}), redirect: init.redirect });
    if (url.origin !== new URL(o.origin).origin) throw new TypeError("fetch failed");
    if (signal?.aborted) throw signal.reason;
    if (o.stall) await new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    if (headers["private-token"] !== o.token) return json({ message: "401 Unauthorized" }, 401);
    if (method === "GET" && failRead) {
      failRead = false;
      throw new TypeError("fetch failed");
    }
    const failure = failures.shift();
    if (failure) return json({ message: "failed" }, failure);
    const failOn = failOns.findIndex((x) => x.method === method && url.pathname.includes(x.match));
    if (failOn >= 0) return json({ message: "failed" }, failOns.splice(failOn, 1)[0]!.status);
    const isWrite = method !== "GET";
    const done = (r: Response) => {
      if (isWrite && o.loseWriteResponse) throw new TypeError("fetch failed");
      return r;
    };
    const over = overrides.find((x) => `${url.pathname}${url.search}`.includes(x.match));
    if (over) return json(over.body);
    if (o.rawAnswer !== undefined) return new Response(o.rawAnswer, { status: 200 });
    if (o.hugeAnswer) return new Response("x".repeat(11 * 1024 * 1024), { status: 200 });
    if (o.stallBody) return new Response(new ReadableStream({ start: (c) => signal?.addEventListener("abort", () => c.error(signal.reason), { once: true }) }), { status: 200 });

    const p = url.pathname.replace(/^\/api\/v4/, "");
    if (p === "/user") return json({ id: userId, username: "foundry" });
    const pm = /^\/projects\/([^/]+)(\/.*)?$/.exec(p);
    if (!pm || decodeURIComponent(pm[1]!) !== o.project) return json({ message: "404 Project Not Found" }, 404);
    const sub = pm[2] ?? "";

    if (sub === "" && method === "GET") return json({ id: 1, path_with_namespace: o.project, default_branch: o.defaultBranch ?? "main" });

    if (sub === "/releases" && method === "GET") {
      const hits = [...releases].sort((a, b) => Date.parse(b.released_at) - Date.parse(a.released_at));
      return json(page(hits, url).map(releaseShape));
    }
    if (sub === "/releases" && method === "POST") {
      const tag = String(body.tag_name);
      if (releases.some((r) => r.tag_name === tag)) return json({ message: "Release already exists" }, 409);
      if (!tags.has(tag)) {
        const commit = resolveRef(String(body.ref ?? ""));
        if (commit === undefined) return json({ message: "Ref is not specified" }, 400);
        tags.set(tag, { commit, message: "" });
      }
      const made: FakeRelease = { tag_name: tag, description: String(body.description ?? ""), released_at: String(body.released_at ?? new Date().toISOString()), created_at: new Date().toISOString(), links: [] };
      releases.push(made);
      return done(json(releaseShape(made), 201));
    }
    const rm = /^\/releases\/([^/]+)(\/assets\/links(?:\/(\d+))?)?$/.exec(sub);
    if (rm) {
      const release = releases.find((r) => r.tag_name === decodeURIComponent(rm[1]!));
      if (!release) return json({ message: "404 Not found" }, 404);
      if (!rm[2] && method === "GET") return json(releaseShape(release));
      if (!rm[2] && method === "PUT") {
        if (typeof body.description === "string") release.description = body.description;
        if (typeof body.released_at === "string") release.released_at = body.released_at;
        return done(json(releaseShape(release)));
      }
      if (!rm[2] && method === "DELETE") {
        releases.splice(releases.indexOf(release), 1);
        return done(json(releaseShape(release)));
      }
      if (rm[2] === "/assets/links" && method === "POST") {
        // GitLab needs the link URLs of a release to be unique
        if (release.links.some((l) => l.url === String(body.url))) return json({ message: "Link already exists" }, 409);
        const link: FakeReleaseLink = { id: nextLink++, name: String(body.name), url: String(body.url), link_type: String(body.link_type ?? "other") };
        release.links.push(link);
        return done(json(linkShape(link), 201));
      }
      if (rm[3] && method === "DELETE") {
        const link = release.links.find((l) => l.id === Number.parseInt(rm[3]!, 10));
        if (!link) return json({ message: "404 Not found" }, 404);
        release.links.splice(release.links.indexOf(link), 1);
        return done(json(linkShape(link)));
      }
    }
    const pk = /^\/packages\/generic\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(sub);
    if (pk && method === "PUT") {
      if (!/^[A-Za-z0-9_.+-]+$/.test(pk[2]!)) return json({ message: "version is invalid" }, 400);
      packages.set(`${pk[1]}/${pk[2]}/${pk[3]}`, bytes ?? new Uint8Array());
      return done(json({ message: "201 Created" }, 201));
    }
    const tm = /^\/repository\/tags\/([^/]+)$/.exec(sub);
    if (tm && method === "GET") {
      const name = decodeURIComponent(tm[1]!);
      const t = tags.get(name);
      return t ? json({ name, message: t.message, commit: { id: t.commit } }) : json({ message: "404 Tag Not Found" }, 404);
    }
    if (sub === "/repository/tags" && method === "POST") {
      const name = String(body.tag_name);
      const commit = resolveRef(String(body.ref ?? ""));
      if (tags.has(name) || commit === undefined) return json({ message: "failed" }, 400);
      tags.set(name, { commit, message: String(body.message ?? "") });
      return done(json({ name, message: String(body.message ?? ""), commit: { id: commit } }, 201));
    }

    if (sub === "/issues" && method === "GET") {
      const label = url.searchParams.get("labels");
      const hits = issues
        .filter((i) => i.state === url.searchParams.get("state") && (label === null || i.labels.includes(label)))
        .sort((a, b) => Date.parse(a.created_at ?? when(a.iid)) - Date.parse(b.created_at ?? when(b.iid)) || a.iid - b.iid);
      return json(page(hits, url).map(issueShape));
    }
    if (sub === "/issues" && method === "POST") {
      const made: FakeIssue = {
        iid: Math.max(0, ...issues.map((i) => i.iid)) + 1,
        title: String(body.title),
        labels: typeof body.labels === "string" ? body.labels.split(",").filter((l) => l !== "") : [],
        state: "opened",
        ...(typeof body.description === "string" ? { description: body.description } : {}),
      };
      issues.push(made);
      return done(json(issueShape(made), 201));
    }
    const im = /^\/issues\/(\d+)(\/notes(?:\/(\d+))?)?$/.exec(sub);
    if (im) {
      const issue = issues.find((i) => i.iid === Number.parseInt(im[1]!, 10));
      if (!issue) return json({ message: "404 Not found" }, 404);
      if (!im[2] && method === "GET") return json(issueShape(issue));
      if (!im[2] && method === "PUT") {
        const add = typeof body.add_labels === "string" ? body.add_labels.split(",") : [];
        const remove = typeof body.remove_labels === "string" ? body.remove_labels.split(",") : [];
        for (const l of add) if (!issue.labels.includes(l)) issue.labels.push(l);
        issue.labels = issue.labels.filter((l) => !remove.includes(l));
        if (typeof body.title === "string") issue.title = body.title;
        if (typeof body.description === "string") issue.description = body.description;
        if (body.state_event === "close") issue.state = "closed";
        if (body.state_event === "reopen") issue.state = "opened";
        return done(json(issueShape(issue)));
      }
      if (im[2] === "/notes" && method === "GET") return json(page([...(issue.notes ?? [])].sort((a, b) => a.id - b.id), url).map(noteShape));
      if (im[2] === "/notes" && method === "POST") {
        const n = newNote(String(body.body));
        (issue.notes ??= []).push(n);
        return done(json(noteShape(n), 201));
      }
      if (im[3] && method === "PUT") {
        const n = issue.notes?.find((x) => x.id === Number.parseInt(im[3]!, 10));
        if (!n) return json({ message: "404 Not found" }, 404);
        n.body = String(body.body);
        return done(json(noteShape(n)));
      }
    }

    if (sub === "/merge_requests" && method === "POST") {
      const src = String(body.source_branch);
      if (!(src in branches) || !(String(body.target_branch) in branches)) return json({ message: "branch missing" }, 400);
      if (mrs.some((m) => m.source_branch === src && m.state === "opened")) return json({ message: "already exists" }, 409);
      const m: FakeMr = { iid: mrs.length + 1, source_branch: src, target_branch: String(body.target_branch), title: String(body.title), description: String(body.description ?? ""), state: "opened", notes: [], approvals: [] };
      mrs.push(m);
      return done(json(mrShape(m), 201));
    }
    if (sub === "/merge_requests" && method === "GET") {
      const state = url.searchParams.get("state");
      const source = url.searchParams.get("source_branch");
      const hits = mrs.filter((m) => (state === null || m.state === state) && (source === null || m.source_branch === source)).sort((a, b) => b.iid - a.iid);
      return json(page(hits, url).map(mrShape));
    }
    if (sub === "/repository/compare" && method === "GET") {
      const from = resolveRef(url.searchParams.get("from") ?? "");
      const to = resolveRef(url.searchParams.get("to") ?? "");
      if (from === undefined || to === undefined) return json({ message: "404 Ref Not Found" }, 404);
      const have = reach(from);
      const commits = [...reach(to)].filter((c) => !have.has(c)).map((id) => ({ id }));
      return json({ commit: { id: to }, commits, diffs: [], compare_timeout: false, compare_same_ref: from === to });
    }
    const mm = /^\/merge_requests\/(\d+)(\/(?:merge|notes|approvals))?$/.exec(sub);
    if (mm) {
      const mr = mrs.find((x) => x.iid === Number.parseInt(mm[1]!, 10));
      if (!mr) return json({ message: "404 Not found" }, 404);
      if (!mm[2] && method === "GET") return json(mrShape(mr));
      if (!mm[2] && method === "PUT") {
        if (typeof body.title === "string") mr.title = body.title;
        if (typeof body.description === "string") mr.description = body.description;
        if (typeof body.target_branch === "string") mr.target_branch = body.target_branch;
        if (body.state_event === "close") mr.state = "closed";
        if (body.state_event === "reopen") mr.state = "opened";
        return done(json(mrShape(mr)));
      }
      if (mm[2] === "/merge" && method === "PUT") {
        if (mr.state !== "opened") return json({ message: "405 Method Not Allowed" }, 405);
        if (body.sha !== branches[mr.source_branch]) return json({ message: "SHA does not match HEAD" }, 409);
        mr.state = "merged";
        mr.merge_commit_sha = sha(nextMerge++);
        const target = branches[mr.target_branch];
        if (target !== undefined) {
          parents.set(mr.merge_commit_sha, [target, branches[mr.source_branch]!]);
          branches[mr.target_branch] = mr.merge_commit_sha;
        }
        return done(json(o.malformedMergeAnswer ? { message: "merged" } : mrShape(mr)));
      }
      if (mm[2] === "/notes" && method === "POST") {
        const n = newNote(String(body.body));
        mr.notes.push(n);
        return done(json(noteShape(n), 201));
      }
      if (mm[2] === "/approvals" && method === "GET") return json({ approved_by: mr.approvals.map((a) => ({ user: { id: a.id, username: a.username } })) });
    }

    if (sub === "/pipelines" && method === "GET") {
      const ref = url.searchParams.get("ref");
      const bySha = url.searchParams.get("sha");
      const hits = pipelines.filter((x) => (ref !== null ? x.ref === ref : x.sha === bySha)).sort((a, b) => b.id - a.id);
      return json(page(hits, url).map((x) => ({ id: x.id, ref: x.ref, sha: x.sha, status: "success" })));
    }
    const jm = /^\/pipelines\/(\d+)\/jobs$/.exec(sub);
    if (jm && method === "GET") {
      const pl = pipelines.find((x) => x.id === Number.parseInt(jm[1]!, 10));
      if (!pl) return json({ message: "404 Not found" }, 404);
      return json(page(pl.jobs, url).map((j, i) => ({ id: i + 1, ...j })));
    }
    return json({ message: "unknown route" }, 404);
  };

  return {
    fetch: fetchFake as typeof fetch,
    requests,
    issues,
    mrs,
    branches,
    releases,
    tags,
    /** The bytes of each generic package file, by `name/version/file`. */
    packages,
    /** The bytes a package address (a release link URL) serves; undefined when there are none. */
    bytesAt: (address: string): Uint8Array | undefined => {
      const m = /\/packages\/generic\/(.+)$/.exec(new URL(address).pathname);
      return m ? packages.get(m[1]!) : undefined;
    },
    /** The next request (after the sign-in check) answers with this status. */
    failNext: (status: number) => void failures.push(status),
    /** The next request with this method whose path holds `match` answers with this status. */
    failOnce: (method: string, match: string, status: number) => void failOns.push({ method, match, status }),
    /** The next GET fails like a lost connection. */
    failReadOnce: () => void (failRead = true),
    /** Moves the head of a branch to a new commit. */
    moveHead: (branch: string) => {
      const next = sha(Object.keys(branches).length * 100 + nextMerge++);
      const old = branches[branch];
      if (old !== undefined) parents.set(next, [old]);
      branches[branch] = next;
    },
    /** A request whose path and query hold `match` answers `body` (200) instead. */
    override: (match: string, body: unknown) => void overrides.push({ match, body }),
    options: o,
  };
}
