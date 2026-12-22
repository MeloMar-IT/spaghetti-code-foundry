/**
 * An in-memory stand-in for the `gh` calls the GitHub work source makes, at the transport (ghTimed) boundary. It keeps the state
 * a later call shows: labels, comment bodies and comment ids. A call it does not know throws, so a new gh call shows up as a failure.
 */
export interface SeedIssue {
  number: number;
  title: string;
  body: string;
  /** As gh prints it. */
  state: "OPEN" | "CLOSED";
  labels: string[];
  createdAt: string;
}
export interface SeedComment {
  author: string;
  body: string;
  createdAt: string;
  /** True when the Foundry's own login wrote it. */
  viewer: boolean;
}
export interface FakeGh {
  run(args: string[], input?: string): string;
}

interface Stored {
  issue: SeedIssue;
  comments: { id: number; author: string; body: string; createdAt: string; viewer: boolean }[];
}

/** The fake for one repository, seeded with issues (and comments by issue number). */
export function fakeGhState(repo: string, seed: { issues: SeedIssue[]; comments?: Record<number, SeedComment[]>; viewerLogin?: string }): FakeGh {
  const issues = new Map<number, Stored>();
  let nextComment = 1000;
  for (const issue of seed.issues) {
    const cs = (seed.comments?.[issue.number] ?? []).map((c) => ({ id: nextComment++, ...c }));
    issues.set(issue.number, { issue: { ...issue, labels: [...issue.labels] }, comments: cs });
  }
  const viewer = seed.viewerLogin ?? "foundry-bot";
  const find = (n: string): Stored => {
    const s = issues.get(Number(n));
    if (!s) throw new Error("GraphQL: Could not resolve to an Issue (HTTP 404)");
    return s;
  };
  const restOf = (s: Stored) => ({ number: s.issue.number, title: s.issue.title, body: s.issue.body, state: s.issue.state, labels: s.issue.labels.map((name) => ({ name })), createdAt: s.issue.createdAt });
  const commentsOf = (s: Stored) =>
    s.comments.map((c) => ({ author: { login: c.author }, body: c.body, createdAt: c.createdAt, url: `https://github.com/${repo}/issues/${s.issue.number}#issuecomment-${c.id}`, viewerDidAuthor: c.viewer }));

  const run = (args: string[], input?: string): string => {
    const [a, b] = args;
    const repoArg = args[args.indexOf("--repo") + 1];
    if (a === "issue" && b === "list") {
      if (repoArg !== repo) throw new Error(`fake gh: unknown repo ${repoArg}`);
      const label = args[args.indexOf("--label") + 1];
      const open = [...issues.values()].filter((s) => s.issue.state === "OPEN" && (label === undefined || s.issue.labels.includes(label)));
      return JSON.stringify(open.map(restOf));
    }
    if (a === "issue" && b === "view") {
      if (repoArg !== repo) throw new Error(`fake gh: unknown repo ${repoArg}`);
      const s = find(args[2]!);
      if (args.includes("--jq")) return `${s.issue.state}\n`;
      const fields = args[args.indexOf("--json") + 1] ?? "";
      if (fields === "comments,labels") return JSON.stringify({ comments: commentsOf(s), labels: s.issue.labels.map((name) => ({ name })) });
      return JSON.stringify(restOf(s));
    }
    if (a === "issue" && b === "comment") {
      if (repoArg !== repo) throw new Error(`fake gh: unknown repo ${repoArg}`);
      const s = find(args[2]!);
      const id = nextComment++;
      s.comments.push({ id, author: viewer, body: input ?? "", createdAt: "2026-01-03T00:00:00Z", viewer: true });
      return `https://github.com/${repo}/issues/${s.issue.number}#issuecomment-${id}\n`;
    }
    if (a === "issue" && b === "edit") {
      if (repoArg !== repo) throw new Error(`fake gh: unknown repo ${repoArg}`);
      const s = find(args[2]!);
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--add-label" && !s.issue.labels.includes(args[i + 1]!)) s.issue.labels.push(args[i + 1]!);
        if (args[i] === "--remove-label") s.issue.labels = s.issue.labels.filter((l) => l !== args[i + 1]);
      }
      return "";
    }
    if (a === "api" && /^repos\/[^/]+\/[^/]+\/issues\/comments\/\d+$/.test(b ?? "") && args.includes("PATCH")) {
      const id = Number(b!.split("/").at(-1));
      for (const s of issues.values()) {
        const c = s.comments.find((x) => x.id === id);
        if (c) {
          c.body = (JSON.parse(input ?? "{}") as { body?: string }).body ?? "";
          return "";
        }
      }
      throw new Error("HTTP 404: Not Found");
    }
    throw new Error(`fake gh: no answer for ${args.join(" ")}`);
  };
  return { run };
}
