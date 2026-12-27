// The child process of `scf plugins check` (see check-run.ts): reads one request over IPC, loads the plugins with the stall
// guard on, answers once and ends. Everything a plugin prints goes to this process's stdout and stderr, which the parent passes on.
import { childCheck, type CheckReply } from "./check-run.js";
import { startStallGuard } from "./stall-guard.js";

/** The longest the child waits for its output to be written before it ends (a plugin's own handles must not hold it). */
const FLUSH_MS = 2_000;

const flushed = (s: NodeJS.WriteStream): Promise<void> =>
  new Promise<void>((done) => {
    s.once("error", () => done());
    s.write("", () => done());
  });

async function answer(reply: CheckReply): Promise<void> {
  const sent = new Promise<void>((done) => {
    if (!process.send) return done();
    try {
      process.send(reply, () => done());
    } catch {
      done();
    }
  });
  const limit = new Promise<void>((done) => setTimeout(done, FLUSH_MS).unref());
  // the plugin's output is written first: a large print must not be cut off by the exit
  await Promise.race([Promise.all([sent, flushed(process.stdout), flushed(process.stderr)]), limit]);
}

process.on("disconnect", () => process.exit(1));
process.once("message", (m) => {
  const run = async (): Promise<void> => {
    let reply: CheckReply;
    let guard: Awaited<ReturnType<typeof startStallGuard>> | undefined;
    try {
      guard = await startStallGuard();
      reply = await childCheck(m, guard);
    } catch (e) {
      reply = { error: String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 500) };
    }
    guard?.stop();
    await answer(reply);
    process.exit(0);
  };
  run().catch(() => process.exit(1));
});
