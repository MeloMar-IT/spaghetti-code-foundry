import type { WorkComment, WorkItem, WorkSource } from "../../src/work-sources/contract.js";

/** An item as the fake keeps it. */
export const workItem = (id: number, o: Partial<WorkItem> = {}): WorkItem => ({ id, title: `Item ${id}`, body: "", statuses: [], state: "open", ...o });

/** An in-memory work source: all seven functions, each call logged in `calls` ("read 1"). Tests override single functions with a spread. */
export function fakeWorkSource(o: { name?: string; items?: { item: WorkItem; comments?: WorkComment[] }[] } = {}) {
  const items = new Map<number, { item: WorkItem; comments: WorkComment[] }>();
  for (const x of o.items ?? []) items.set(x.item.id, { item: { ...x.item, statuses: [...x.item.statuses] }, comments: [...(x.comments ?? [])] });
  const calls: string[] = [];
  let posted = 0;
  const need = (id: number) => {
    const e = items.get(id);
    if (!e) throw new Error(`no item ${id}`);
    return e;
  };
  const source: WorkSource = {
    name: o.name ?? "fake",
    listOpen(status, limit) {
      calls.push(`listOpen ${status} ${limit}`);
      return [...items.values()].filter((e) => e.item.state === "open" && e.item.statuses.includes(status)).slice(0, limit).map((e) => ({ ...e.item }));
    },
    read(id) {
      calls.push(`read ${id}`);
      const e = items.get(id);
      return e ? { item: { ...e.item, statuses: [...e.item.statuses] }, comments: e.comments.map((c) => ({ ...c })) } : null;
    },
    postComment(id, body) {
      calls.push(`postComment ${id}`);
      const e = need(id);
      const c: WorkComment = { id: `c${++posted}`, author: "foundry", body, createdAt: "2026-01-01T00:00:00Z", mine: true };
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
  };
  return { source, items, calls };
}
