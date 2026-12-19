/**
 * The two tools of an API model call (steps/api.ts): `read_file` and `list_files`. Both only answer for paths in the
 * caller's allow-list, relative to `cwd`. Nothing here writes a file or starts a process.
 */
import { constants } from "node:fs";
import { lstat, open, realpath, stat, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

export const API_TOOLS: readonly { name: "read_file" | "list_files"; description: string; schema: object }[] = [
  {
    name: "read_file",
    description: "Read one whole text file. The path is relative to the project folder. Only some files may be read.",
    schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
  },
  {
    name: "list_files",
    description: 'List the files and sub-folders (ending in "/") of a folder that may be read. "" is the project folder.',
    schema: { type: "object", properties: { dir: { type: "string" } }, required: ["dir"], additionalProperties: false },
  },
];

export type ToolAnswer = { ok: true; content: string } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

const isGitPart = (part: string): boolean => part.toLowerCase() === ".git";

/** The path as it is looked up in the allow-list, or why it is refused. With `dir`, `""` and `.` mean the root. */
export function checkPath(p: unknown, files: ReadonlySet<string>, o?: { dir?: boolean }): { ok: true; rel: string } | { ok: false; error: string } {
  if (typeof p !== "string") return fail("the path must be a string");
  const path = p.replaceAll("\\", "/");
  if (path.includes("\0")) return fail("the path is not valid");
  if (isAbsolute(path) || path.startsWith("/") || /^[A-Za-z]:/.test(path)) return fail(`${p}: absolute paths are not allowed`);
  const parts = path.split("/");
  if (parts.includes("..")) return fail(`${p}: ".." is not allowed`);
  if (parts.some(isGitPart)) return fail(`${p}: .git is not allowed`);
  const rel = parts.filter((part) => part !== "" && part !== ".").join("/");
  if (o?.dir) return { ok: true, rel };
  if (!rel) return fail("the path is empty");
  if (!files.has(rel)) return fail(`${p} is not in the list of files that may be read`);
  return { ok: true, rel };
}

/**
 * Is the real place of `rel` inside the real root and outside `.git`? A file must also be where it says it is, or at
 * another allow-listed path: a link does not open a file the caller did not allow.
 */
function contained(realRoot: string, real: string, files: ReadonlySet<string>, rel: string, kind: "file" | "dir"): boolean {
  const there = relative(realRoot, real);
  if (there === ".." || there.startsWith(`..${sep}`) || isAbsolute(there)) return false;
  const parts = there.split(sep);
  if (parts.some(isGitPart)) return false;
  if (kind === "dir") return true;
  const found = parts.join("/");
  return found === rel || files.has(found);
}

const code = (e: unknown): string => (e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : "unknown error");

/** No absolute path in the text: only the error code of the file system. */
const fsError = (rel: string, e: unknown): { ok: false; error: string } =>
  fail(["ENOENT", "ENOTDIR"].includes(code(e)) ? `${rel || "."} does not exist` : `${rel || "."} cannot be read (${code(e)})`);

/**
 * The whole of an allow-listed file, or an error: never a part of it. The checks are made for the file that was really
 * opened, and the bytes are read through the same handle, so a swap between check and read does not lead elsewhere.
 */
export async function readAllowedFile(
  cwd: string,
  files: ReadonlySet<string>,
  p: unknown,
  maxBytes: number,
  hooks?: { beforeOpen?: () => void; afterOpen?: () => void },
  signal?: AbortSignal,
): Promise<ToolAnswer & { rel?: string }> {
  const checked = checkPath(p, files);
  if (!checked.ok) return checked;
  const { rel } = checked;
  const path = join(cwd, rel);
  const changed = `${rel} changed while it was read; it was not read`;
  let handle: FileHandle | undefined;
  try {
    hooks?.beforeOpen?.();
    signal?.throwIfAborted();
    // never wait for the writer of a FIFO
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const opened = await handle.stat({ bigint: true });
    hooks?.afterOpen?.();
    signal?.throwIfAborted();
    if (!opened.isFile()) return fail(`${rel} is not a file`);
    const [realRoot, real] = await Promise.all([realpath(cwd), realpath(path)]);
    if (!contained(realRoot, real, files, rel, "file")) return fail(`${rel} is a link to a place that may not be read`);
    const there = await lstat(real, { bigint: true });
    if (there.dev !== opened.dev || there.ino !== opened.ino) return fail(changed);
    const size = Number(opened.size);
    if (size > maxBytes) return fail(`${rel} is ${size} bytes, over the limit of ${maxBytes} bytes; it was not read`);
    signal?.throwIfAborted();
    // one byte more than the size, to see a file that grew
    const buffer = Buffer.alloc(size + 1);
    let got = 0;
    while (got < buffer.length) {
      const { bytesRead } = await handle.read(buffer, got, buffer.length - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (got !== size || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs) return fail(changed);
    return { ok: true, content: buffer.toString("utf8", 0, size), rel };
  } catch (e) {
    if (signal?.aborted) throw e;
    return fsError(rel, e);
  } finally {
    await handle?.close();
  }
}

async function visible(cwd: string, realRoot: string, files: ReadonlySet<string>, rel: string, kind: "file" | "dir"): Promise<boolean> {
  try {
    const real = await realpath(join(cwd, rel));
    if (!contained(realRoot, real, files, rel, kind)) return false;
    const info = await stat(real);
    return kind === "file" ? info.isFile() : info.isDirectory();
  } catch {
    return false; // gone or unreadable: left out of the listing
  }
}

/** The direct children of a folder. The names come from the allow-list; the disk is only used to check them. */
export async function listAllowed(cwd: string, files: ReadonlySet<string>, dir: unknown, signal?: AbortSignal): Promise<ToolAnswer> {
  const checked = checkPath(dir, files, { dir: true });
  if (!checked.ok) return checked;
  const { rel } = checked;
  const prefix = rel ? `${rel}/` : "";
  const children = new Map<string, "file" | "dir">();
  for (const entry of files) {
    signal?.throwIfAborted();
    const known = checkPath(entry, files);
    if (!known.ok || !known.rel.startsWith(prefix)) continue;
    const rest = known.rel.slice(prefix.length);
    const slash = rest.indexOf("/");
    children.set(prefix + (slash < 0 ? rest : rest.slice(0, slash)), slash < 0 ? "file" : "dir");
  }
  let realRoot: string;
  try {
    realRoot = await realpath(cwd);
    const real = await realpath(join(cwd, rel));
    if (!contained(realRoot, real, files, rel, "dir")) return fail(`${rel} is a link to a place that may not be read`);
  } catch (e) {
    return fsError(rel, e);
  }
  if (rel && !children.size) return fail(`${rel} holds no file that may be read`);
  const names: string[] = [];
  for (const [name, kind] of children) {
    signal?.throwIfAborted();
    if (await visible(cwd, realRoot, files, name, kind)) names.push(kind === "dir" ? `${name}/` : name);
  }
  names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { ok: true, content: names.length ? names.join("\n") : "(no files)" };
}

/** Runs one tool call of the model. `read` is the file whose content the answer holds. */
export async function runTool(
  name: string,
  input: unknown,
  ctx: { cwd: string; files: ReadonlySet<string>; maxFileBytes: number; signal?: AbortSignal },
): Promise<ToolAnswer & { read?: string }> {
  const args: Record<string, unknown> = input !== null && typeof input === "object" ? { ...input } : {};
  if (name === "list_files") return listAllowed(ctx.cwd, ctx.files, args.dir ?? "", ctx.signal);
  if (name !== "read_file") return fail(`unknown tool ${name}; only read_file and list_files exist`);
  const answer = await readAllowedFile(ctx.cwd, ctx.files, args.path, ctx.maxFileBytes, undefined, ctx.signal);
  return answer.ok ? { ok: true, content: answer.content, read: answer.rel } : fail(answer.error);
}
