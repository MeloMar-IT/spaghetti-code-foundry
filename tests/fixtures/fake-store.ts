import { compareCodeUnits } from "../../src/code-unit-order.js";
import type { Comment, Issue, RestIssue, UpsertOptions, UpsertResult } from "../../src/github.js";
import { isStatusComment, sameBody, STATUS_MARKER } from "../../src/github.js";
import type { StoryView, ViewComment } from "../../src/stories/local-map.js";
import { checkFields, commentLines, foundryIds, jsonText, pickFields, plainText, ticketText } from "../../src/stories/local-text.js";
import type { ChangeId, GhCall, StoryFileCopy, StoryState, StoryStore, SyncStories } from "../../src/stories/store.js";
import { checkChangeFields, type FakeChange, type FakeComment, FakePlatform } from "./fake-platform.js";

export interface FakeStory {
  number: number; title: string; body: string; state: "open" | "closed"; stateReason: "completed" | "not_planned" | "reopened" | null;
  labels: string[]; comments: FakeComment[]; createdAt: string; updatedAt: string; closedAt: string | null;
}
export interface FakeStoreOptions {
  /** The login the store writes on its comments (default "fake-user"). */
  login?: string;
  now?: () => Date;
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const whole = (n: unknown, max = Number.MAX_SAFE_INTEGER): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 1 && n <= max;
function num(n: unknown): number {
  if (!whole(n)) throw new Error("not an issue number");
  return n;
}
function listSize(n: unknown, max = 1000): number {
  if (!whole(n, max)) throw new Error("not a list size");
  return n;
}
function pageCount(n: number, what: string): void {
  if (!Number.isInteger(n) || n < 1) throw new Error(`${what} must be a whole number of 1 or more`);
}
const desc = (a: FakeStory, b: FakeStory): number => b.number - a.number;
const reasonOf = (reason: unknown): "completed" | "not_planned" => {
  if (reason !== "completed" && reason !== "not planned" && reason !== "not_planned") throw new Error("not a close reason");
  return reason === "completed" ? "completed" : "not_planned";
};

/**
 * An in-memory store for tests: the stories (issues) with comments and labels, plus everything of `FakePlatform` (change requests,
 * branches, checks, CI runs, releases). It answers like `LocalStore` for the stories and builds the step texts with the same text
 * functions, so no jq or gh is needed. It is the reference adapter of the store contract (tests/store-contract.ts).
 */
export class FakeStore extends FakePlatform implements StoryStore {
  readonly stories: FakeStory[] = [];
  /** What `stepOpenStories` and `stepOpenChange` print. */
  readonly printed: string[] = [];
  private readonly known = new Set<string>();

  constructor(repo = "fake/repo", o: FakeStoreOptions = {}) {
    super(repo, o.login ?? "fake-user", o.now ?? (() => new Date()));
  }

  private url(n: number): string { return `https://fake.invalid/${this.repo}/issues/${n}`; }
  private find(n: number): FakeStory | undefined { return this.stories.find((s) => s.number === n); }
  private need(issue: number): FakeStory {
    const n = num(issue);
    const s = this.find(n);
    if (!s) throw new Error(`story #${n} does not exist`);
    return s;
  }
  private rest(s: FakeStory): RestIssue {
    return {
      number: s.number, state: s.state, state_reason: s.stateReason, title: s.title, body: s.body, labels: s.labels.map((name) => ({ name })),
      html_url: this.url(s.number), created_at: s.createdAt, updated_at: s.updatedAt, closed_at: s.closedAt,
    };
  }
  private issue(s: FakeStory): Issue {
    return { number: s.number, title: s.title, labels: s.labels.map((name) => ({ name })), body: s.body, state: s.state.toUpperCase(), ...(s.stateReason ? { stateReason: s.stateReason } : {}), createdAt: s.createdAt, updatedAt: s.updatedAt };
  }
  private has = (s: FakeStory, label: string): boolean => s.labels.some((l) => same(l, label));
  private open(): FakeStory[] { return this.stories.filter((s) => s.state === "open").sort(desc); }
  private all(): FakeStory[] { return [...this.stories].sort(desc); }
  private touch(s: FakeStory): void { s.updatedAt = this.iso(); }

  /** The story as gh shows it, for the text functions of local-text.ts. */
  private view(issue: number): StoryView {
    const s = this.need(issue);
    const url = this.url(s.number);
    const comments: ViewComment[] = s.comments.map((c) => ({
      id: `IC_${s.number}_${c.id}`, author: { login: c.author }, authorAssociation: "NONE", body: c.body, createdAt: c.createdAt, includesCreatedEdit: false,
      isMinimized: false, minimizedReason: "", reactionGroups: [], url: `${url}#issuecomment-${c.id}`, viewerDidAuthor: c.author === this.login,
    }));
    return {
      number: s.number, title: s.title, state: s.state === "closed" ? "CLOSED" : "OPEN", body: s.body, url,
      labels: s.labels.map((name) => ({ id: "", name, description: "", color: "ededed" })), comments, createdAt: s.createdAt, updatedAt: s.updatedAt, closedAt: s.closedAt,
    };
  }

  // the synchronous core: the async API and `sync()` both call these
  private make(o: { title: string; body: string; labels: string[]; files?: readonly StoryFileCopy[] }): FakeStory {
    if (o.files?.length) throw new Error("a story of the fake store cannot carry files; nothing was kept");
    if (typeof o.title !== "string" || !o.title.trim()) throw new Error("the story title is empty");
    const now = this.iso();
    const labels = o.labels.filter((l, i) => o.labels.findIndex((x) => same(x, l)) === i);
    const s: FakeStory = { number: Math.max(0, ...this.stories.map((x) => x.number)) + 1, title: o.title, body: o.body, state: "open", stateReason: null, labels, comments: [], createdAt: now, updatedAt: now, closedAt: null };
    this.stories.push(s);
    labels.forEach((l) => this.known.add(l));
    return s;
  }
  private addComment(issue: number, body: string): { url: string; id: number } {
    const s = this.need(issue);
    const id = this.nextCommentId();
    s.comments.push({ id, author: this.login, body, createdAt: this.iso() });
    this.touch(s);
    return { url: this.url(s.number), id };
  }
  /** Removals first (any case); an added label that is also removed stays; a label is never added twice. */
  private relabel(issue: number, add: string | undefined, remove: string[]): void {
    const s = this.need(issue);
    const kept = s.labels.filter((l) => !remove.some((r) => same(r, l) && !(add !== undefined && same(add, r))));
    s.labels = add !== undefined && !kept.some((l) => same(l, add)) ? [...kept, add] : kept;
    if (add !== undefined) this.known.add(add);
    this.touch(s);
  }
  private shut(issue: number, reason: "completed" | "not_planned"): FakeStory {
    const s = this.need(issue);
    if (s.state !== "closed") {
      s.state = "closed";
      s.stateReason = reason;
      s.closedAt = this.iso();
      this.touch(s);
    }
    return s;
  }
  private openJson(limit: number, fields: string): string {
    checkFields(fields);
    return jsonText(this.open().slice(0, limit).map((s) => pickFields(this.view(s.number), fields)));
  }

  // reads
  async listByLabel(label: string): Promise<RestIssue[]> { return this.all().filter((s) => this.has(s, label)).slice(0, 100).map((s) => this.rest(s)); }
  async listOpenWithLabel(label: string, o: { limit: number }): Promise<Issue[]> {
    return this.open().filter((s) => this.has(s, label)).slice(0, listSize(o.limit)).map((s) => this.issue(s));
  }
  async listOpenWithAnyLabel(label: string, anyOf: string[], o: { limit: number }): Promise<Issue[]> {
    return this.open().filter((s) => this.has(s, label) && anyOf.some((l) => this.has(s, l))).slice(0, listSize(o.limit)).map((s) => this.issue(s));
  }
  async listClosedWithAnyLabel(anyOf: string[], o: { limit: number }): Promise<Issue[]> {
    return this.stories.filter((s) => s.state === "closed" && anyOf.some((l) => this.has(s, l)))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.number - a.number).slice(0, listSize(o.limit)).map((s) => this.issue(s));
  }
  async listWithBodies(limit: number): Promise<Issue[]> { return this.all().slice(0, listSize(limit)).map((s) => this.issue(s)); }
  async isClosed(issue: number): Promise<boolean> { return this.need(issue).state === "closed"; }
  async stateAndLabels(issue: number): Promise<{ state: string; labels: { name: string }[] }> {
    const s = this.need(issue);
    return { state: s.state.toUpperCase(), labels: s.labels.map((name) => ({ name })) };
  }
  async searchOverrules(o: { since: string; limit: number }): Promise<{ number: number; updatedAt?: string }[]> {
    const limit = listSize(o.limit);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(o.since) || Number.isNaN(Date.parse(o.since))) throw new Error("not a date");
    const since = Date.parse(o.since);
    return this.all().filter((s) => Date.parse(s.updatedAt) >= since && s.comments.some((c) => /overrule/i.test(c.body))).slice(0, limit).map((s) => ({ number: s.number, updatedAt: s.updatedAt }));
  }
  async listOpenByLabelPages(label: string, o: { fromPage: number; pages: number }): Promise<{ pages: Map<number, RestIssue[]>; next: number }> {
    pageCount(o.pages, "pages");
    pageCount(o.fromPage, "fromPage");
    const list = this.open().filter((s) => this.has(s, label)).map((s) => this.rest(s));
    const pages = new Map<number, RestIssue[]>();
    for (let p = o.fromPage; p < o.fromPage + o.pages; p++) {
      const page = list.slice((p - 1) * 100, p * 100);
      pages.set(p, page);
      if (page.length < 100) return { pages, next: 1 };
    }
    return { pages, next: o.fromPage + o.pages };
  }
  async listOpen(o: { pages: number }): Promise<{ issues: RestIssue[]; cut: boolean }> {
    pageCount(o.pages, "pages");
    const list = this.open();
    return { issues: list.slice(0, o.pages * 100).map((s) => this.rest(s)), cut: list.length > o.pages * 100 };
  }
  async listAll(o: { pages: number; fromPage?: number }): Promise<{ issues: RestIssue[]; cut: boolean }> {
    pageCount(o.pages, "pages");
    const from = o.fromPage ?? 1;
    pageCount(from, "fromPage");
    const list = this.all();
    const start = (from - 1) * 100;
    const end = start + o.pages * 100;
    return { issues: list.slice(start, end).map((s) => this.rest(s)), cut: list.length > end };
  }
  async listNewest(): Promise<RestIssue[]> { return (await this.listNewestCut()).issues; }
  async listNewestCut(): Promise<{ issues: RestIssue[]; cut: boolean }> {
    const list = this.all();
    return { issues: list.slice(0, 100).map((s) => this.rest(s)), cut: list.length >= 100 };
  }
  async get(issue: number): Promise<RestIssue | undefined> {
    const s = this.find(num(issue));
    return s && this.rest(s);
  }
  async states(numbers: number[], o?: { before?: () => void }): Promise<Map<number, StoryState>> {
    o?.before?.();
    const out = new Map<number, StoryState>();
    for (const n of new Set(numbers.filter((x) => whole(x)))) out.set(n, this.need(n).state);
    return out;
  }
  async state(issue: number): Promise<StoryState> { return this.need(issue).state; }
  async labels(): Promise<string[]> {
    const names = new Set(this.known);
    this.stories.forEach((s) => s.labels.forEach((l) => names.add(l)));
    return [...names].sort(compareCodeUnits);
  }
  async ensureLabel(name: string): Promise<void> { this.known.add(name); }
  async createLabelIfMissing(name: string): Promise<void> { this.known.add(name); }
  async comments(issue: number): Promise<Comment[]> {
    const s = this.need(issue);
    return s.comments.map((c) => this.asComment(c, this.url(s.number)));
  }

  // writes
  async create(o: { title: string; body: string; labels: string[]; files?: readonly StoryFileCopy[] }, _timeoutMs?: number, guard?: () => void): Promise<RestIssue> {
    guard?.();
    return this.rest(this.make(o));
  }
  async edit(issue: number, o: { title?: string; body: string }): Promise<RestIssue> {
    const s = this.need(issue);
    s.title = o.title ?? s.title;
    s.body = o.body;
    this.touch(s);
    return this.rest(s);
  }
  async setLabels(issue: number, add: string | undefined, remove: string[], _timeoutMs?: number, guard?: () => void): Promise<void> {
    this.need(issue);
    guard?.();
    this.relabel(issue, add, remove);
  }
  async comment(issue: number, body: string): Promise<string | undefined> { return String(this.addComment(issue, body).id); }
  async upsertStatusComment(issue: number, body: string, o: UpsertOptions): Promise<UpsertResult> {
    const onPr = o.on === "pr";
    const target: { comments: FakeComment[] } = onPr ? this.change(issue) : this.need(issue);
    const base = onPr ? this.change(issue).url : this.url(num(issue));
    const match = o.match ?? isStatusComment;
    const text = isStatusComment({ body }) ? body : `${body}\n\n${STATUS_MARKER}`;
    const login = this.login;
    const ours = target.comments.filter((c) => c.author === login && match(this.asComment(c, base)));
    const none: UpsertResult = { changed: false, removed: 0, left: 0, login };
    if (!ours.length) {
      if (!o.create) return none;
      const id = this.nextCommentId();
      target.comments.push({ id, author: login, body: text, createdAt: this.iso() });
      return { id: String(id), changed: true, created: true, removed: 0, left: 0, login };
    }
    const first = ours[0]!;
    const changed = !sameBody(first.body, text);
    if (changed) first.body = text;
    const extra = new Set(ours.slice(1));
    target.comments.splice(0, target.comments.length, ...target.comments.filter((c) => !extra.has(c)));
    return { id: String(first.id), changed, removed: extra.size, left: 0, login };
  }
  async close(issue: number, reason: "completed" | "not_planned"): Promise<RestIssue> { return this.rest(this.shut(issue, reasonOf(reason))); }
  async reopen(issue: number): Promise<RestIssue> {
    const s = this.need(issue);
    s.state = "open";
    s.stateReason = "reopened";
    s.closedAt = null;
    this.touch(s);
    return this.rest(s);
  }

  // what flow steps save and print
  async stepIssue(issue: number): Promise<string> { return jsonText(pickFields(this.view(issue), "body,number,title,updatedAt")); }
  async stepBody(issue: number): Promise<string> { return `${this.view(issue).body}\n`; }
  async stepText(issue: number): Promise<string> { return ticketText(this.view(issue)); }
  async stepComments(issue: number): Promise<string> { return commentLines(this.view(issue)); }
  async stepFoundryComments(issue: number): Promise<string> { return foundryIds(this.view(issue)); }
  async stepComment(issue: number, body: string): Promise<string> {
    const c = this.addComment(issue, body);
    return `${c.url}#issuecomment-${c.id}\n`;
  }
  async stepCreate(o: { title: string; body: string; labels: string[] }): Promise<string> { return `${this.url(this.make(o).number)}\n`; }
  async stepTitle(issue: number): Promise<string> { return `${this.view(issue).title}\n`; }
  async stepLabels(issue: number): Promise<string> { return this.view(issue).labels.map((l) => `${l.name}\n`).join(""); }
  async stepCommentsAndLabels(issue: number): Promise<string> { return jsonText(pickFields(this.view(issue), "comments,labels")); }
  async stepPlainText(issue: number): Promise<string> { return plainText(this.view(issue)); }
  async stepAuthors(issue: number): Promise<string> {
    this.need(issue);
    return `${this.login} \n`;
  }
  async stepClose(issue: number, reason: "completed" | "not planned"): Promise<string> {
    this.shut(issue, reasonOf(reason));
    return "";
  }
  async stepFindChange(branch: string): Promise<string> {
    const c = await this.findChange(branch);
    if (!c) throw new Error(`no pull requests found for branch "${branch}"`);
    return `${c.url}\n`;
  }
  async stepReviewDecision(branch: string): Promise<string> {
    await this.stepFindChange(branch);
    return "\n";
  }
  async stepListChanges(o: { head: string; base: string }): Promise<string> {
    return jsonText(this.changes.filter((c) => c.state === "open" && c.head === o.head && c.base === o.base).map((c) => ({ number: c.number, headRefName: c.head, state: "OPEN", isDraft: c.draft, author: { login: this.login, is_bot: false } })));
  }
  async stepLogin(): Promise<string> { return this.login; }
  async stepCommentOnChange(pr: ChangeId, body: string): Promise<string> {
    const c = this.addChangeComment(pr, body);
    return `${c.url}#issuecomment-${c.id}\n`;
  }
  async stepSetReady(pr: ChangeId, ready: boolean): Promise<string> {
    this.change(pr).draft = !ready;
    return "";
  }
  async stepChangeText(pr: number): Promise<string> {
    const c = this.change(pr);
    return `# PR #${c.number} ${c.title}\n${c.body}\n`;
  }
  async stepReviewComments(pr: number): Promise<string> {
    this.change(pr);
    return "";
  }
  async stepReviews(pr: number): Promise<string> {
    return this.change(pr).comments.filter((c) => !/claude-factory|spaghetti-code-foundry/.test(c.body)).map((c) => `--- ${c.author}:\n${c.body}\n`).join("");
  }
  async stepOpenStories(o: { limit?: number; comments: boolean; state?: "open" | "all" }): Promise<number> {
    this.printed.push(this.openJson(listSize(o.limit ?? 1000), o.comments ? "number,title,body,labels,comments" : "number,title,body,labels"));
    return 0;
  }
  async stepOpenChange(o: { head: string; base?: string; title: string; body: string; draft?: boolean }): Promise<number> {
    this.printed.push(`${this.makeChange(o).url}\n`);
    return 0;
  }
  async stepChecks(_branch: string): Promise<number> { return 0; }
  async stepCheckout(pr: ChangeId): Promise<number> {
    this.change(pr);
    return 0;
  }
  /** Merges the open change of the branch; 1 when there is none. */
  async stepMerge(branch: string): Promise<number> {
    const c = await this.findChange(branch);
    if (!c) return 1;
    this.merge(c.number);
    return 0;
  }

  /** The synchronous part works on the same memory and never calls `run`. */
  sync(_run: GhCall): SyncStories {
    const story = (s: FakeStory) => ({ number: s.number, title: s.title, state: s.state.toUpperCase(), body: s.body });
    const changes = (list: FakeChange[], fields: string): string => {
      const names = checkChangeFields(fields, this.changeJson(list[0] ?? this.changeSample()));
      return jsonText(list.map((c) => Object.fromEntries(names.map((f) => [f, this.changeJson(c)[f]]))));
    };
    return {
      get: (n) => { const s = this.find(num(n)); return s && story(s); },
      list: (limit) => this.all().slice(0, listSize(limit)).map(story),
      setBody: (n, body) => { const s = this.need(n); s.body = body; this.touch(s); },
      view: (n, fields) => jsonText(pickFields(this.view(n), fields)),
      openList: (limit, fields) => this.openJson(listSize(limit), fields),
      create: (o) => `${this.url(this.make(o).number)}\n`,
      comment: (n, body) => { const c = this.addComment(n, body); return `${c.url}#issuecomment-${c.id}\n`; },
      setLabels: (n, add, remove) => { this.relabel(n, add, remove); },
      close: (n, reason) => { this.shut(n, reasonOf(reason)); },
      viewer: () => `${this.login}\n`,
      listChanges: (o) => {
        if (o.state !== "open" && o.state !== "all") throw new Error("not a state");
        return changes(this.changes.filter((c) => (o.state === "all" || c.state === "open") && (o.head === undefined || c.head === o.head)).slice(0, listSize(o.limit)), o.fields);
      },
      viewChange: (pr, fields) => {
        const c = this.change(pr);
        const names = checkChangeFields(fields, this.changeJson(c));
        return jsonText(Object.fromEntries(names.map((f) => [f, this.changeJson(c)[f]])));
      },
      openChange: (o) => `${this.makeChange(o).url}\n`,
      updateChange: (pr, o) => { this.editChange(pr, o); },
      requestReview: (pr, who) => {
        if (typeof who !== "string" || !who || who.startsWith("-") || /\s/.test(who)) throw new Error("not a reviewer");
        const c = this.change(pr);
        if (!c.reviewers.includes(who)) c.reviewers.push(who);
      },
    };
  }

  /** A change that is not in the list, only to know the field names of an empty `listChanges`. */
  private changeSample() {
    return { number: 0, url: "", head: "", base: "", title: "", body: "", draft: false, state: "open" as const, createdAt: "", mergedAt: null, mergeCommit: null, comments: [], reviewers: [] };
  }
}
