import type { WorkComment, WorkItem, WorkSource } from "../../src/work-sources/contract.js";

/** An item as the fake keeps it. */
export const workItem = (id: number, o: Partial<WorkItem> = {}): WorkItem => ({ id, title: `Item ${id}`, body: "", statuses: [], state: "open", ...o });

/**
 * An in-memory work source: all seven functions, each call logged in `calls` ("read 1"). Tests override single functions with a spread.
 * With `writes: true` it also has create, edit, close and reopen (#2201).
 */
export function fakeWorkSource(o: { name?: string; items?: { item: WorkItem; comments?: WorkComment[] }[]; writes?: boolean } = {}) {
  const items = new Map<number, { item: WorkItem; comments: WorkComment[] }>();
  for (const x of o.items ?? []) items.set(x.item.id, { item: { ...x.item, statuses: [...x.item.statuses] }, comments: [...(x.comments ?? [])] });
  const calls: string[] = [];
  let posted = 0;
  // every comment gets a later time than the one before, so the order of comments by `createdAt` is the order they were written in
  let clock = 0;
  const stamp = () => new Date(Date.UTC(2026, 0, 1) + ++clock * 1000).toISOString();
  /** A comment of a person (or any author) on an item, written now by the fake clock. */
  const addComment = (id: number, c: Partial<WorkComment> & { body: string }): WorkComment => {
    const e = items.get(id);
    if (!e) throw new Error(`no item ${id}`);
    const full: WorkComment = { id: `p${e.comments.length + 1}`, author: "ann", createdAt: stamp(), mine: false, ...c };
    e.comments.push(full);
    return full;
  };
  const need = (id: number) => {
    const e = items.get(id);
    if (!e) throw new Error(`no item ${id}`);
    return e;
  };
  const source: WorkSource = {
    name: o.name ?? "fake",
    listOpen(status, limit, _signal, offset = 0) {
      calls.push(`listOpen ${status} ${limit}${offset > 0 ? ` ${offset}` : ""}`);
      return [...items.values()].filter((e) => e.item.state === "open" && e.item.statuses.includes(status)).slice(offset, offset + limit).map((e) => ({ ...e.item }));
    },
    read(id) {
      calls.push(`read ${id}`);
      const e = items.get(id);
      return e ? { item: { ...e.item, statuses: [...e.item.statuses] }, comments: e.comments.map((c) => ({ ...c })) } : null;
    },
    postComment(id, body) {
      calls.push(`postComment ${id}`);
      const e = need(id);
      const c: WorkComment = { id: `c${++posted}`, author: "foundry", body, createdAt: stamp(), mine: true };
      e.comments.push(c);
      return { id: c.id };
    },
    editComment(id, commentId, body) {
      calls.push(`editComment ${id} ${commentId}`);
      const c = need(id).comments.find((x) => x.id === commentId);
      if (!c) throw new Error("no such comment");
      c.body = body;
    },
    addStatus(id, status) {
      calls.push(`addStatus ${id} ${status}`);
      const e = need(id);
      if (!e.item.statuses.includes(status)) e.item.statuses.push(status);
    },
    removeStatus(id, status) {
      calls.push(`removeStatus ${id} ${status}`);
      const e = need(id);
      e.item.statuses = e.item.statuses.filter((s) => s !== status);
    },
    isClosed(id) {
      calls.push(`isClosed ${id}`);
      return need(id).item.state === "closed";
    },
    ...(o.writes
      ? {
          create(item) {
            const id = Math.max(0, ...items.keys()) + 1;
            calls.push(`create ${id}`);
            const made: WorkItem = { id, title: item.title, body: item.body, statuses: [...item.statuses], state: "open", createdAt: stamp() };
            items.set(id, { item: made, comments: [] });
            return { ...made, statuses: [...made.statuses] };
          },
          edit(id, change) {
            calls.push(`edit ${id}`);
            const e = need(id);
            if (change.title !== undefined) e.item.title = change.title;
            e.item.body = change.body;
          },
          close(id, reason) {
            calls.push(`close ${id} ${reason}`);
            need(id).item.state = "closed";
          },
          reopen(id) {
            calls.push(`reopen ${id}`);
            need(id).item.state = "open";
          },
        }
      : {}),
  };
  return { source, items, calls, addComment };
}
