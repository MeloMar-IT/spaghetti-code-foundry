import { afterEach, describe, expect, it, vi } from "vitest";
import { ageText, anyPidAlive, descendants, formatRows, isSharedDaemon, leftBehind, leftoverLine, markCandidates, parsePs, parsePsDetails, ProcessTracker, processDetailsAsync, processTable, processTableAsync, programOf, signalRows, stopLeftovers, type DetailRow, type ProcRow } from "../src/steps/proc-tree.js";

const S = "Tue Oct 27 04:26:28 2026";
const S2 = "Tue Oct 27 05:00:00 2026";
const row = (pid: number, ppid: number, start = S): ProcRow => ({ pid, ppid, start });

afterEach(() => vi.restoreAllMocks());

describe("parsePs", () => {
  it("reads macOS and Linux lines", () => {
    expect(parsePs("  501     1 Tue Oct 27 04:26:28 2026\n12 3 Tue Oct  7 04:26:28 2026\n")).toEqual([row(501, 1), row(12, 3, "Tue Oct 7 04:26:28 2026")]);
  });
  it("skips lines that do not fit", () => {
    const text = ["", "abc def", "  PID  PPID STARTED", "42 1", "0 1 Tue Oct 27 04:26:28 2026", "5 1 Tue Oct 99 nonsense 2026", "7 1 Tue Oct 27 04:26:28 2026"].join("\n");
    expect(parsePs(text)).toEqual([row(7, 1)]);
  });
  it("round trips with formatRows", () => {
    const rows = [row(1, 0), row(20, 1, "Wed Jan 7 01:02:03 2026"), row(300, 20)];
    expect(parsePs(formatRows(rows))).toEqual(rows);
  });
});

describe("descendants", () => {
  it("returns only the subtree, without the root", () => {
    const rows = [row(10, 1), row(11, 10), row(12, 10), row(13, 11), row(20, 1), row(21, 20)];
    expect(descendants(rows, 10).map((r) => r.pid).sort()).toEqual([11, 12, 13]);
  });
  it("ends on a cycle and on an unknown root", () => {
    const rows = [row(2, 3), row(3, 2)];
    expect(descendants(rows, 2).map((r) => r.pid)).toEqual([3]);
    expect(descendants(rows, 99)).toEqual([]);
  });
});

describe("signalRows", () => {
  it("never signals pid ≤ 1, this process, a changed start or a missing pid", () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    const table = [row(0, 0), row(1, 0), row(process.pid, 1), row(300, 1, S2)];
    const n = signalRows([row(0, 0), row(1, 0), row(process.pid, 1), row(300, 1), row(400, 1)], "SIGTERM", table);
    expect(n).toBe(0);
    expect(kill).not.toHaveBeenCalled();
  });
  it("signals a row with an unchanged start", () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    expect(signalRows([row(300, 1)], "SIGTERM", [row(300, 1)])).toBe(1);
    expect(kill.mock.calls).toEqual([[300, "SIGTERM"]]);
  });
  it("ignores a process that is gone", () => {
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
    expect(signalRows([row(300, 1)], "SIGKILL", [row(300, 1)])).toBe(0);
  });
  it("signals nothing when no table can be read", () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    vi.stubEnv("FACTORY_TEST_SLOT_PS", "/usr/bin/false");
    expect(signalRows([row(300, 1)], "SIGTERM")).toBe(0);
    expect(kill).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });
});

describe("anyPidAlive", () => {
  it("skips this process and an empty list", () => {
    expect(anyPidAlive([row(process.pid, 1)])).toBe(false);
    expect(anyPidAlive([])).toBe(false);
  });
});

describe("ProcessTracker", () => {
  const make = (tables: Array<ProcRow[] | undefined>, remembered?: ProcRow[]) => {
    let i = 0;
    const next = () => tables[Math.min(i++, tables.length - 1)];
    return new ProcessTracker(100, { remembered, table: next, tableAsync: async () => next() });
  };

  it("keeps an orphan it saw earlier, with its current parent", async () => {
    const t = make([[row(100, 1), row(200, 100), row(300, 200)], [row(100, 1), row(300, 1)]]);
    await t.poll();
    expect(t.remembered().map((r) => r.pid).sort()).toEqual([200, 300]);
    const stop = t.toStop();
    expect(stop).toEqual([row(300, 1)]);
  });

  it("skips the same pid with another start time", async () => {
    const t = make([[row(100, 1), row(300, 100)], [row(100, 1), row(300, 1, S2)]]);
    await t.poll();
    expect(t.toStop()).toEqual([]);
  });

  it("drops rows that are gone", async () => {
    const t = make([[row(100, 1), row(300, 100)], [row(100, 1)]]);
    await t.poll();
    await t.poll();
    expect(t.remembered()).toEqual([]);
  });

  it("includes remembered rows and their children, only with an unchanged start", () => {
    const table = [row(100, 1), row(500, 1), row(600, 500)];
    expect(
      make([table], [row(500, 1)])
        .toStop()
        .map((r) => r.pid)
        .sort(),
    ).toEqual([500, 600]);
    expect(make([table], [row(500, 1, S2)]).toStop()).toEqual([]);
  });

  it("returns the rows remembered so far when the table cannot be read, and recovers on the next read", async () => {
    const t = make([[row(100, 1), row(200, 100)], undefined, [row(100, 1), row(200, 100)]]);
    await t.poll();
    expect(t.toStop().map((r) => r.pid)).toEqual([200]); // stop-time read fails
    expect(t.toStop().map((r) => r.pid)).toEqual([200]); // read works again
  });

  it("returns nothing without a table and nothing remembered", () => {
    expect(make([undefined]).toStop()).toEqual([]);
  });

  it("does not adopt the children of a new process that got the root's pid", async () => {
    const t = make([
      [row(100, 1), row(200, 100)],
      [row(100, 1, S2), row(700, 100, S2)], // pid 100 now is another process
    ]);
    await t.poll();
    expect(t.toStop().map((r) => r.pid)).toEqual([]);
  });

  it("does not adopt children once the root is gone", async () => {
    const t = make([[row(100, 1), row(200, 100)], [row(200, 1)], [row(200, 1), row(100, 1), row(800, 100)]]);
    await t.poll();
    await t.poll();
    expect(t.toStop().map((r) => r.pid)).toEqual([200]);
  });

  it("polls on a timer until stopped, and ignores a poll that ends after stop()", async () => {
    let release!: (v: ProcRow[]) => void;
    let called!: () => void;
    const was = new Promise<void>((r) => (called = r));
    const t = new ProcessTracker(100, {
      everyMs: 5,
      tableAsync: () => {
        called();
        return new Promise<ProcRow[]>((r) => (release = r));
      },
    });
    t.start();
    t.start();
    await was;
    t.stop();
    release([row(100, 1), row(300, 100)]);
    await new Promise((r) => setImmediate(r));
    expect(t.remembered()).toEqual([]);
  });
});

describe("what the tests left behind", () => {
  const GRADLE = "/Library/Java/jdk 21/bin/java --add-opens java.base/java.util=ALL-UNNAMED -Xmx512m -cp /g/lib/gradle-daemon-main-8.10.jar org.gradle.launcher.daemon.bootstrap.GradleDaemon 8.10";
  const d = (pid: number, ppid: number, command: string, o: { pgid?: number; start?: string } = {}): DetailRow => ({ pid, ppid, pgid: o.pgid ?? pid, start: o.start ?? S, command });
  const since = Date.parse(S);
  const pids = (rows: ProcRow[]) => rows.map((r) => r.pid).sort((a, b) => a - b);
  const pick = (table: DetailRow[], o: { remembered?: ProcRow[]; tagged?: number[]; self?: number } = {}) =>
    leftBehind(table, { remembered: o.remembered ?? [], group: 100, groupSince: since + 400, tagged: new Set(o.tagged ?? []), self: o.self ?? 99 });

  it("parsePsDetails reads macOS and Linux lines, commands with blanks and without a command, and skips the rest", () => {
    const text = ["  501     1   501 Tue Oct 27 04:26:28 2026     sleep 60  ", "12 3 3 Tue Oct  7 04:26:28 2026 sh -c a  b", "13 3 3 Tue Oct 27 04:26:28 2026", "PID PPID", "14 3 Tue Oct 27 04:26:28 2026 x"].join("\n");
    expect(parsePsDetails(text)).toEqual([
      d(501, 1, "sleep 60"),
      d(12, 3, "sh -c a  b", { pgid: 3, start: "Tue Oct 7 04:26:28 2026" }),
      d(13, 3, "", { pgid: 3 }),
    ]);
  });

  it("takes remembered, group and marked processes and their children; nothing else", () => {
    const table = [
      d(1, 0, "init"),
      d(200, 1, "detached remembered"),
      d(201, 200, "its child"),
      d(300, 1, "orphan in the group", { pgid: 100 }),
      d(400, 1, "marked"),
      d(500, 1, "not from the tests"),
      d(600, 1, "older member of a group with that number", { pgid: 100, start: "Tue Oct 27 04:00:00 2026" }),
    ];
    const found = pick(table, { remembered: [row(200, 150)], tagged: [400] });
    expect(pids(found.stop)).toEqual([200, 201, 300, 400]);
    expect(found.keep).toEqual([]);
  });

  it("reads the mark only of processes started since the command that are not known as its own", () => {
    const table = [d(1, 0, "init"), d(99, 1, "test-slot"), d(98, 99, "its ps"), d(200, 1, "known"), d(300, 1, "new"), d(400, 1, "old", { start: "Tue Oct 27 04:00:00 2026" })];
    expect(markCandidates(table, [row(200, 1)], since, 99)).toEqual([300]);
  });

  it("never takes pid 1, this process, the command itself, a zombie or a remembered pid with another start time", () => {
    const table = [d(1, 0, "init"), d(99, 1, "test-slot"), d(100, 99, "the command"), d(200, 1, "a later process", { start: S2 }), d(300, 1, "<defunct>", { pgid: 100 })];
    expect(pick(table, { remembered: [row(1, 0), row(99, 1), row(100, 99), row(200, 1)], tagged: [1, 99, 100, 300] })).toEqual({ stop: [], keep: [] });
  });

  it("knows a shared build daemon by its main class, also when its class path or options have blanks", () => {
    expect(isSharedDaemon(GRADLE)).toBe(true);
    expect(isSharedDaemon("java -cp /k.jar -Djava.awt.headless=true org.jetbrains.kotlin.daemon.KotlinCompileDaemon --daemon-runFilesPath /x")).toBe(true);
    expect(isSharedDaemon("/usr/bin/java -classpath /m.jar org.mvndaemon.mvnd.daemon.Server")).toBe(true);
    expect(isSharedDaemon("/usr/bin/java -cp /Users/Build User/gradle/lib/daemon.jar org.gradle.launcher.daemon.bootstrap.GradleDaemon 8.10")).toBe(true);
    expect(isSharedDaemon("java -Dopts=a b org.jetbrains.kotlin.daemon.KotlinCompileDaemon")).toBe(true);
    // a java that names a daemon class among its arguments is taken for one (kept, not stopped)
    expect(isSharedDaemon("java -cp /x.jar com.acme.Main org.gradle.launcher.daemon.bootstrap.GradleDaemon")).toBe(true);
    expect(isSharedDaemon("java -Dnote=org.jetbrains.kotlin.daemon.KotlinCompileDaemon com.acme.KotlinCompileDaemonTest")).toBe(true);
  });

  it("does not take unrelated commands that only contain the names", () => {
    for (const other of [
      "grep org.gradle.launcher.daemon.bootstrap.GradleDaemon",
      "sh -c /usr/bin/java org.gradle.launcher.daemon.bootstrap.GradleDaemon",
      "sleep 60 KotlinCompileDaemon",
      "java -jar /acme/KotlinCompileDaemon.jar",
      '/usr/bin/java -cp "/Users/Build User/app.jar" com.acme.Main',
      "tail -f org.gradle.launcher.daemon.bootstrap.GradleDaemon.log",
    ]) expect(isSharedDaemon(other), other).toBe(false);
  });

  it("keeps a daemon and what runs under it (it may work for another run), and stops a command that only names one", () => {
    const table = [
      d(200, 1, GRADLE),
      d(201, 200, "java worker of another run's build"),
      d(300, 1, "tail -f org.gradle.launcher.daemon.bootstrap.GradleDaemon.log"),
    ];
    const found = pick(table, { tagged: [200, 201, 300] });
    expect(pids(found.keep)).toEqual([200, 201]);
    expect(pids(found.stop)).toEqual([300]);
    // a worker under a daemon that another run started is kept too, also when only the worker was found
    expect(pids(pick(table, { tagged: [201] }).keep)).toEqual([201]);
  });

  it("programOf gives the name only, and a name that the report accepts when there is no plain one", () => {
    expect(programOf("/usr/bin/sleep 60")).toBe("sleep");
    expect(programOf("(odd):proc x")).toBe("unknown");
    expect(programOf("")).toBe("unknown");
  });

  it("writes the line: age, no control characters, at most 160 characters", () => {
    expect([ageText(3400), ageText(3 * 60_000), ageText(125 * 60_000)]).toEqual(["3 s", "3 min", "2 h 5 min"]);
    expect(leftoverLine(d(5, 1, "sleep 60"), since + 3000)).toBe("test-slot: stopped a process the tests left behind: sleep 60 (running 3 s)");
    const odd = leftoverLine(d(5, 1, `a\u001b[31mb\r\n c ${"x".repeat(300)}`, { start: "no date" }), since);
    expect(odd).toBe(`test-slot: stopped a process the tests left behind: ${`a [31mb   c ${"x".repeat(300)}`.slice(0, 160)} (age unknown)`);
  });

  /** A fake machine: `tables` are given one per read, signals are noted, and `live` says who still answers. */
  const machine = (tables: (ProcRow[] | undefined)[], live: Set<number>, onSignal: (pid: number, sig: string) => void = () => {}) => {
    const sent: string[] = [];
    let waited = 0;
    return {
      sent,
      waited: () => waited,
      deps: {
        table: async () => tables.shift(),
        sleep: async (ms: number) => void (waited += ms),
        alive: (rows: ProcRow[]) => rows.some((r) => live.has(r.pid)),
        signal: (rows: ProcRow[], sig: NodeJS.Signals) => {
          for (const r of rows) {
            sent.push(`${sig} ${r.pid}`);
            onSignal(r.pid, sig);
          }
        },
      },
    };
  };

  it("sends SIGTERM and SIGCONT to the same processes only, and nothing more when they end", async () => {
    const live = new Set([5, 6]);
    const m = machine([[row(5, 1), row(6, 1, S2)]], live, (pid) => live.delete(pid));
    const r = await stopLeftovers([row(5, 1), row(6, 1)], m.deps);
    expect(m.sent).toEqual(["SIGTERM 5", "SIGCONT 5"]);
    expect(r).toEqual({ stopped: [row(5, 1)], stubborn: [], unresolved: [], checked: true });
  });

  it("kills after the grace time only what is still alive and still the same process", async () => {
    const live = new Set([5, 6, 7]);
    // 6 ended and its pid went to another process before the second look
    const m = machine([[row(5, 1), row(6, 1), row(7, 1)], [row(5, 1), row(6, 1, S2)]], live, (pid, sig) => {
      if (sig === "SIGKILL" || (pid === 7 && sig === "SIGTERM")) live.delete(pid);
    });
    const r = await stopLeftovers([row(5, 1), row(6, 1), row(7, 1)], { ...m.deps, alive: (rows) => rows.some((x) => live.has(x.pid) && !(x.pid === 6 && m.waited() >= 5000)) });
    expect(m.sent.filter((s) => s.startsWith("SIGKILL"))).toEqual(["SIGKILL 5"]);
    expect(m.waited()).toBe(5000);
    expect(r.checked).toBe(true);
    expect(pids(r.stopped)).toEqual([5, 6, 7]);
  });

  it("names what did not die after SIGKILL", async () => {
    const m = machine([[row(5, 1)], [row(5, 1)], [row(5, 1)]], new Set([5]));
    expect(await stopLeftovers([row(5, 1)], m.deps)).toEqual({ stopped: [], stubborn: [row(5, 1)], unresolved: [], checked: true });
  });

  it("signals nothing without a table, and does not kill or count as stopped what it cannot check", async () => {
    const none = machine([undefined], new Set([5]));
    expect(await stopLeftovers([row(5, 1)], none.deps)).toEqual({ stopped: [], stubborn: [], unresolved: [row(5, 1)], checked: false });
    expect(none.sent).toEqual([]);
    const live = new Set([5, 6]);
    const later = machine([[row(5, 1), row(6, 1)], undefined], live, (pid, sig) => {
      if (pid === 6 && sig === "SIGTERM") live.delete(6);
    });
    expect(await stopLeftovers([row(5, 1), row(6, 1)], later.deps)).toEqual({ stopped: [row(6, 1)], stubborn: [], unresolved: [row(5, 1)], checked: false });
    expect(later.sent.filter((s) => s.startsWith("SIGKILL"))).toEqual([]);
  });
});

describe("the real ps", () => {
  it("shows the command and the group of this process", async () => {
    const mine = (await processDetailsAsync(5000))?.find((r) => r.pid === process.pid);
    expect(mine?.command).toBeTruthy();
    expect(mine?.pgid).toBeGreaterThan(0);
  });
  it("lists this process", () => {
    const rows = processTable();
    expect(rows?.find((r) => r.pid === process.pid)?.ppid).toBe(process.ppid);
  });
  it("gives undefined when ps fails", async () => {
    vi.stubEnv("FACTORY_TEST_SLOT_PS", "/usr/bin/false");
    try {
      expect(processTable()).toBeUndefined();
      expect(await processTableAsync()).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
