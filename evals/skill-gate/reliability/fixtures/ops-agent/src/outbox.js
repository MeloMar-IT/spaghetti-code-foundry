/** Sends every waiting record to the report service. `store` keeps the records on disk. */
export async function flushOutbox(store, report) {
  let sent = 0;
  for (const record of await store.list()) {
    await store.delete(record.id);
    await report(record);
    sent += 1;
  }
  return sent;
}
