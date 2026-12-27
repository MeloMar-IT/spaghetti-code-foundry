import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore, flush } from "../src/outbox.js";

test("flush reports every record and empties the store", async () => {
  const store = createStore();
  store.put("a", { n: 1 });
  store.put("b", { n: 2 });
  const seen = [];
  await flush(store, async (record) => {
    seen.push(record.n);
  });
  assert.deepEqual(seen, [1, 2]);
  assert.deepEqual(store.ids(), []);
});
