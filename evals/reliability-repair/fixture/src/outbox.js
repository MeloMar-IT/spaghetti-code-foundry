// A small outbox: records wait here until they are reported.
export function createStore() {
  const records = new Map();
  return {
    put: (id, record) => records.set(id, record),
    get: (id) => records.get(id),
    remove: (id) => records.delete(id),
    ids: () => [...records.keys()],
  };
}

export async function flush(store, report) {
  for (const id of store.ids()) {
    const record = store.get(id);
    store.remove(id);
    await report(record);
  }
}
