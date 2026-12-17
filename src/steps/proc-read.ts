// The process table from /proc, for a Linux machine where `ps` is missing or fails. The rows look like those of `ps`
// (the same start text), so the code that stops a step's processes does not care where a table came from.
import { readdirSync, readFileSync } from "node:fs";
import type { DetailRow } from "./proc-tree.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const TICKS = 100; // clock ticks a second (CLK_TCK) on every Linux that matters

const text = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined; // gone, or not readable
  }
};

/** The start time the way `ps -o lstart` writes it ("Wed Dec 17 10:00:00 2026", the day not padded), in local time. */
export function startText(ms: number): string {
  const d = new Date(Math.floor(ms / 1000) * 1000);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} ${d.getFullYear()}`;
}

/** One `/proc/<pid>/stat` line → pid, parent, group, state, start (clock ticks since boot) and the name; undefined when it does not fit. */
export function parseStat(line: string): { pid: number; comm: string; state: string; ppid: number; pgid: number; ticks: number } | undefined {
  const open = line.indexOf("(");
  const close = line.lastIndexOf(")"); // the name may hold ")" and blanks
  if (open < 1 || close < open) return undefined;
  const f = line.slice(close + 2).split(" ");
  const pid = Number(line.slice(0, open));
  const ppid = Number(f[1]);
  const pgid = Number(f[2]);
  const ticks = Number(f[19]);
  if (![pid, ppid, pgid, ticks].every(Number.isSafeInteger) || pid <= 0) return undefined;
  return { pid, comm: line.slice(open + 1, close), state: f[0] ?? "", ppid, pgid, ticks };
}

/** Every process with its group and command line, read from `<root>/proc`. Undefined when that folder cannot be read. */
export function procTable(root = "/"): DetailRow[] | undefined {
  const proc = `${root.replace(/\/$/, "")}/proc`;
  let names: string[];
  try {
    names = readdirSync(proc).filter((n) => /^\d+$/.test(n));
  } catch {
    return undefined;
  }
  const btime = Number(/^btime\s+(\d+)/m.exec(text(`${proc}/stat`) ?? "")?.[1]);
  if (!Number.isFinite(btime)) return undefined;
  const rows: DetailRow[] = [];
  for (const n of names) {
    const st = parseStat(text(`${proc}/${n}/stat`) ?? "");
    if (!st) continue;
    const cmd = (text(`${proc}/${n}/cmdline`) ?? "").split("\0").filter(Boolean).join(" ");
    const command = st.state === "Z" ? `[${st.comm}] <defunct>` : cmd || `[${st.comm}]`;
    rows.push({ pid: st.pid, ppid: st.ppid, pgid: st.pgid, start: startText((btime + st.ticks / TICKS) * 1000), command });
  }
  return rows;
}
