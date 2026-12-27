import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { MAX_PLUGINS, REGISTER_TIMEOUT_MS, loadPlugins, pluginsView, type PluginEntry } from "./load.js";
import type { StallGuard } from "./stall-guard.js";

/** The script `scf plugins check` runs in a child process (built next to this file's compiled twin). */
export const CHECK_CHILD_SCRIPT = fileURLToPath(new URL("../../dist/plugins/check-child.js", import.meta.url));
/** Time for the child to start and to report, on top of the limits of the plugins themselves. */
export const CHECK_GRACE_MS = 15_000;
/** The most plugin output that is passed on; the rest is left out. */
export const MAX_PLUGIN_OUTPUT = 64 * 1024;
/** After the child has ended, how long its output pipes may stay open (a plugin's own subprocess can hold them). */
export const DRAIN_MS = 1_000;

export type PluginsViewData = ReturnType<typeof pluginsView>;

export interface CheckRequest {
  entries: PluginEntry[];
  blockedDirs: string[];
  pluginSettings?: Record<string, unknown> | undefined;
}

export type CheckReply = { view: PluginsViewData } | { error: string };

export type CheckOutcome =
  | { kind: "view"; view: PluginsViewData }
  | { kind: "error"; reason: string }
  | { kind: "late"; ms: number }
  | { kind: "stopped"; code: number | null; signal: NodeJS.Signals | null }
  | { kind: "missing" };

/** The whole time `scf plugins check` waits for the child: import and register(api) of every plugin, and the start. */
export function checkDeadlineMs(plugins: number): number {
  return plugins * 2 * REGISTER_TIMEOUT_MS + CHECK_GRACE_MS;
}

const RequestSchema = z.object({
  entries: z.array(z.object({ module: z.string(), options: z.record(z.string(), z.unknown()) })).max(MAX_PLUGINS),
  blockedDirs: z.array(z.string()),
  pluginSettings: z.record(z.string(), z.unknown()).optional(),
});

const isView = (v: unknown): v is PluginsViewData =>
  typeof v === "object" && v !== null && typeof (v as { apiVersion?: unknown }).apiVersion === "string" && Array.isArray((v as { plugins?: unknown }).plugins) && Array.isArray((v as { problems?: unknown }).problems);

function parseReply(m: unknown): CheckReply | undefined {
  if (typeof m !== "object" || m === null) return undefined;
  const r = m as { view?: unknown; error?: unknown };
  if (isView(r.view)) return { view: r.view };
  if (typeof r.error === "string") return { error: r.error.slice(0, 500) };
  return undefined;
}

/** What the child does: loads the plugins as `scf plugins check` shows them. Never throws; always disposes what it loaded. */
export async function childCheck(req: unknown, guard?: StallGuard): Promise<CheckReply> {
  const parsed = RequestSchema.safeParse(req);
  if (!parsed.success) return { error: "the plugin check got a request it cannot read" };
  const { entries, blockedDirs, pluginSettings } = parsed.data;
  let reg: Awaited<ReturnType<typeof loadPlugins>> | undefined;
  try {
    reg = await loadPlugins(entries, { blockedDirs, pluginSettings: () => pluginSettings, ...(guard ? { guard } : {}) });
    return { view: pluginsView(reg, reg.entries) };
  } catch (e) {
    return { error: String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 500) };
  } finally {
    reg?.dispose?.();
  }
}

/**
 * Passes output on line by line. The bytes of both streams count together: after `maxBytes` one line says that the rest
 * is left out. A trailing "\r" is dropped; an unfinished last line is passed on by end().
 */
export function outputForwarder(say: (line: string) => void, maxBytes = MAX_PLUGIN_OUTPUT): { push(chunk: Buffer, stream?: string): void; end(): void } {
  const pending = new Map<string, string>();
  let used = 0;
  let full = false;
  const emit = (line: string): void => {
    if (full) return;
    say(line.endsWith("\r") ? line.slice(0, -1) : line);
  };
  const stop = (): void => {
    if (full) return;
    full = true;
    say("(more plugin output left out)");
  };
  return {
    push(chunk, stream = "") {
      if (full) return;
      let text = chunk;
      if (used + text.length > maxBytes) {
        text = text.subarray(0, maxBytes - used);
        used = maxBytes;
      } else {
        used += text.length;
      }
      const all = (pending.get(stream) ?? "") + text.toString("utf8");
      const lines = all.split("\n");
      pending.set(stream, lines.pop() ?? "");
      for (const l of lines) emit(l);
      if (used >= maxBytes && chunk.length > text.length) {
        // the cut-off part of the line is shown as far as it goes, then the note
        const rest = pending.get(stream) ?? "";
        pending.set(stream, "");
        if (rest) emit(rest);
        stop();
      }
    },
    end() {
      for (const [k, rest] of pending) {
        pending.set(k, "");
        if (rest) emit(rest);
      }
    },
  };
}

/**
 * Runs the plugin check in a child Node process and waits for its answer, at most `deadlineMs`. The plugins never run in
 * this process: one that blocks its loop or ends the process costs only the child, which is killed (with everything it
 * started, where the platform allows). Plugin options travel over the IPC channel only. What the child writes to stdout
 * and stderr goes to `output` (capped). Never rejects.
 */
export function runCheckChild(req: CheckRequest, o: { script?: string; deadlineMs: number; output: (line: string) => void }): Promise<CheckOutcome> {
  const script = o.script ?? CHECK_CHILD_SCRIPT;
  if (!existsSync(script)) return Promise.resolve({ kind: "missing" });
  return new Promise<CheckOutcome>((resolve) => {
    const posix = process.platform !== "win32";
    const forward = outputForwarder(o.output);
    let reply: CheckReply | undefined;
    let timedOut = false;
    let ended: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let settled = false;
    let drain: NodeJS.Timeout | undefined;
    let child: ReturnType<typeof fork>;
    try {
      child = fork(script, [], { execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"], detached: posix });
    } catch {
      resolve({ kind: "stopped", code: null, signal: null });
      return;
    }
    const killTree = (): void => {
      if (posix && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL"); // the child leads its own process group
        } catch {
          /* already gone */
        }
      }
      child.kill("SIGKILL");
    };
    // What the plugins left running (also with output that does not go through the pipes) is ended with the child. The group
    // id is the child's own pid, so only its group is reached.
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(drain);
      killTree();
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (child.connected) child.disconnect();
      forward.end();
      if (reply) resolve("view" in reply ? { kind: "view", view: reply.view } : { kind: "error", reason: reply.error });
      else if (timedOut) resolve({ kind: "late", ms: o.deadlineMs });
      else resolve({ kind: "stopped", code: ended?.code ?? null, signal: ended?.signal ?? null });
    };
    const deadline = setTimeout(() => {
      timedOut = true;
      killTree();
      clearTimeout(drain);
      drain = setTimeout(finish, DRAIN_MS);
    }, o.deadlineMs);
    child.stdout?.on("data", (c: Buffer) => forward.push(c, "out"));
    child.stderr?.on("data", (c: Buffer) => forward.push(c, "err"));
    child.stdout?.on("error", () => undefined);
    child.stderr?.on("error", () => undefined);
    child.on("message", (m) => {
      reply ??= parseReply(m);
    });
    child.once("error", finish);
    child.once("exit", (code, signal) => {
      ended = { code, signal };
      // the pipes close with the child; a subprocess of a plugin that holds them open must not hold the check
      clearTimeout(drain);
      drain = setTimeout(finish, DRAIN_MS);
    });
    child.once("close", finish);
    try {
      child.send(req, (e) => {
        if (e) killTree();
      });
    } catch {
      killTree();
    }
  });
}
