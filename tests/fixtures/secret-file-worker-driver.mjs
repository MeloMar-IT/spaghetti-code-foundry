// Run by tests/secret-file-worker.test.ts: operations of the built code (`npm run build` first) through the secret-file
// worker (#2040). The file backend is forced. SCF_DRIVER_OP is one of: basic, responsive-find, fifo-recover, timeout-add,
// timeout-remove, queue-order, exit-after-timeout. FACTORY_HOME, SCF_CREDENTIAL_KEY_FILE, SCF_DRIVER_OTHER_KEY_FILE,
// SCF_DRIVER_KEYITEM, SCF_DRIVER_VALUE and SCF_DRIVER_GATE come from the test. It prints one JSON line and never prints the
// value or a key: only whether they matched.
// A lock that the driver's parent (the test process, alive for the whole run) holds stands in for a slow store. A worker
// waits for it at most 2 s (its own bound), so no operation hangs; the driver removes that lock when the case says so.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

delete process.env.SCF_SECURITY_BIN;
Object.defineProperty(process, "platform", { value: "linux" });
const dist = (p) => import(new URL(`../../dist/${p}`, import.meta.url).href);
const kc = await dist("credentials/keychain.js");
await dist("credentials/secret-file.js");
const runner = await dist("credentials/secret-file-runner.js");
const { StoreError } = await dist("auth/store.js");

const home = process.env.FACTORY_HOME;
const lock = join(home, "auth.lock");
const vault = join(home, "secrets.json");
const gate = process.env.SCF_DRIVER_GATE;
const value = process.env.SCF_DRIVER_VALUE ?? "";
const SERVICE = "example-service";
const ACCOUNT = "example-account";

const signal = (name) => writeFileSync(`${gate}.${name}`, "");
const describeError = (e) => ({
  name: e?.name,
  code: e?.code,
  kind: e?.kind,
  keyError: e instanceof kc.KeyError,
  storeError: e instanceof StoreError,
  leaks: !!value && String(e?.message).includes(value),
});
const attempt = async (call) => {
  try {
    return { ok: true, result: await call() };
  } catch (e) {
    return { ok: false, error: describeError(e) };
  }
};
const holdLock = () => {
  mkdirSync(lock);
  writeFileSync(join(lock, "pid"), String(process.ppid));
};
const stepAway = () => rmSync(lock, { recursive: true, force: true });
const starts = () => runner.secretFileWorkerStartsForTests();
// Waits until `count` more workers have started since `base` (the previous operation's worker may still be exiting).
async function untilStarts(base, count) {
  const end = Date.now() + 10_000;
  while (starts() - base < count) {
    if (Date.now() >= end) throw new Error("the expected worker did not start");
    await new Promise((done) => setImmediate(done));
  }
}
// The workers are unref'd, so a wait for one to exit needs its own handle: nothing else would keep this process running.
async function idle() {
  const keepAlive = setInterval(() => undefined, 1000);
  try {
    await runner.whenSecretFileWorkerIdle();
  } finally {
    clearInterval(keepAlive);
  }
}

const ops = {
  async basic() {
    const out = { mode: runner.secretFileWorkerMode() };
    await kc.addItemAsync(SERVICE, ACCOUNT, value);
    out.found = (await kc.findItemAsync(SERVICE, ACCOUNT)) === value;
    out.has = await kc.hasItemAsync(SERVICE, ACCOUNT);
    out.removed = await kc.deleteItemAsync(SERVICE, ACCOUNT);
    out.foundAfter = await kc.findItemAsync(SERVICE, ACCOUNT);
    out.removedAgain = await kc.deleteItemAsync(SERVICE, ACCOUNT);
    const keyItem = process.env.SCF_DRIVER_KEYITEM;
    await kc.addItemAsync(kc.KEYCHAIN_SERVICE, "key-1", keyItem);
    out.keyFound = (await kc.findKeyAsync("key-1")) === keyItem;
    await kc.addItemAsync(SERVICE, ACCOUNT, value);
    // each new worker reads the environment of its own start
    const keyFile = process.env.SCF_CREDENTIAL_KEY_FILE;
    process.env.SCF_CREDENTIAL_KEY_FILE = process.env.SCF_DRIVER_OTHER_KEY_FILE;
    out.wrongKey = await attempt(() => kc.findItemAsync(SERVICE, ACCOUNT));
    delete process.env.SCF_CREDENTIAL_KEY_FILE;
    out.noKey = await attempt(() => kc.findItemAsync(SERVICE, ACCOUNT));
    process.env.SCF_CREDENTIAL_KEY_FILE = keyFile;
    writeFileSync(vault, "{");
    out.notJson = await attempt(() => kc.findItemAsync(SERVICE, ACCOUNT));
    await idle();
    out.lockGone = !existsSync(lock);
    return out;
  },

  // The worker waits for the lock; the main thread must keep running its timers and callbacks meanwhile.
  async "responsive-find"() {
    await kc.addItemAsync(SERVICE, ACCOUNT, value);
    holdLock();
    let settled = false;
    const call = attempt(() => kc.findItemAsync(SERVICE, ACCOUNT)).then((r) => {
      settled = true;
      return r;
    });
    let immediates = 0;
    let timers = 0;
    const interval = setInterval(() => timers++, 5);
    const deadline = Date.now() + 10_000;
    try {
      while ((timers < 1 || immediates < 1) && Date.now() < deadline) {
        await new Promise((done) =>
          setImmediate(() => {
            immediates++;
            done();
          }),
        );
      }
    } finally {
      clearInterval(interval);
    }
    if (timers < 1 || immediates < 1) throw new Error("the main thread did not run its timers and callbacks");
    const pending = !settled;
    stepAway();
    const r = await call;
    await idle();
    return { pending, timers, immediates, matched: r.ok && r.result === value, lockGone: !existsSync(lock) };
  },

  // secrets.json is a FIFO: a read is refused at once (O_NONBLOCK), the lock is released, and the next call works.
  async "fifo-recover"() {
    await kc.addItemAsync(SERVICE, ACCOUNT, value);
    const text = readFileSync(vault, "utf8");
    rmSync(vault);
    execFileSync("mkfifo", [vault]);
    const refused = await attempt(() => kc.findItemAsync(SERVICE, ACCOUNT));
    await idle();
    const lockGone = !existsSync(lock);
    rmSync(vault);
    writeFileSync(vault, text, { mode: 0o600 });
    const again = await attempt(() => kc.findItemAsync(SERVICE, ACCOUNT));
    return { refused: refused.error, lockGone, recovered: again.ok && again.result === value };
  },

  // The limit runs out while a worker waits for the lock: the call is unconfirmed, a call queued behind it does not
  // start a worker of its own, and once the stuck worker has gone the next call works.
  async "timeout-add"() {
    return timedOut("add");
  },
  async "timeout-remove"() {
    return timedOut("remove");
  },

  // A is in its worker; B waits in the queue and gets a worker only after A's worker has exited.
  async "queue-order"() {
    await kc.addItemAsync(SERVICE, ACCOUNT, value);
    holdLock();
    const base = starts();
    const a = attempt(() => kc.findItemAsync(SERVICE, ACCOUNT));
    await untilStarts(base, 1); // A has its worker
    const b = attempt(() => kc.findItemAsync(SERVICE, ACCOUNT)); // queued behind A
    const startsWhileStuck = starts() - base;
    stepAway();
    const ra = await a;
    const startsAtA = starts() - base; // A answers before its worker exits: B has not started
    const rb = await b;
    await idle();
    return {
      startsWhileStuck,
      startsAtA,
      startsAfter: starts() - base,
      a: ra.ok && ra.result === value,
      b: rb.ok && rb.result === value,
      lockGone: !existsSync(lock),
    };
  },

  // Nothing keeps the process alive after a timed-out call: the driver ends while its worker still waits for the lock.
  async "exit-after-timeout"() {
    holdLock();
    const r = await attempt(() => kc.findItemAsync(SERVICE, ACCOUNT, { timeoutMs: 200 }));
    signal("rejected");
    return { error: r.error };
  },
};

async function timedOut(kind) {
  if (kind === "remove") await kc.addItemAsync(SERVICE, ACCOUNT, value);
  holdLock();
  const base = starts();
  const first = attempt(() =>
    kind === "add"
      ? kc.addItemAsync(SERVICE, ACCOUNT, value, { timeoutMs: 300 })
      : kc.deleteItemAsync(SERVICE, ACCOUNT, { timeoutMs: 300 }),
  );
  await untilStarts(base, 1); // the first operation has its worker
  const busy = await attempt(() => kc.findItemAsync(SERVICE, ACCOUNT, { timeoutMs: 100 })); // queued behind the stuck worker
  const startsWhileStuck = starts() - base; // the busy call got no worker of its own
  const rejected = await first;
  await idle(); // the stuck worker ends by its own lock wait, and writes nothing
  const heldByOther = existsSync(lock); // not ours: the driver's parent holds it
  stepAway();
  const present = await attempt(() => kc.findItemAsync(SERVICE, ACCOUNT));
  const recovered = await attempt(async () => {
    await kc.addItemAsync(SERVICE, ACCOUNT, value);
    return kc.findItemAsync(SERVICE, ACCOUNT);
  });
  return {
    first: rejected.error,
    busy: busy.error,
    startsWhileStuck,
    heldByOther,
    presentAfter: present.ok ? present.result !== undefined : false,
    recovered: recovered.ok && recovered.result === value,
    lockGone: !existsSync(lock),
  };
}

const op = ops[process.env.SCF_DRIVER_OP ?? ""];
if (!op) throw new Error("unknown SCF_DRIVER_OP");
process.stdout.write(JSON.stringify(await op()) + "\n");
