// Loaded into every Node process of a test step (NODE_OPTIONS --require, set by tools/test-activity/env.sh).
// Records, per test file, the processes it starts, the git calls it makes and the TCP ports it listens on, as JSON
// lines appended to FACTORY_TEST_ACTIVITY_FILE. tools/test-activity.mjs merges them. It never changes what a call
// does, returns or throws; when anything goes wrong it does nothing. CommonJS, so --require works in ESM projects.
"use strict";

const TEST_FILE = /[._-](?:test|spec)\.[cm]?[jt]sx?$/i;
const MAX_LINES = 5000;
const GUARD = Symbol.for("claude-factory.test-activity");

/** A path without a "?query" or "#part" behind the last separator, which is at index `slash`. */
function withoutQuery(path, slash) {
  const cut = path.slice(slash + 1).search(/[?#]/);
  return cut < 0 ? path : path.slice(0, slash + 1 + cut);
}

/** What stands before the line and column of a stack frame, without `at`, `async` and the function name. */
function placeOf(line) {
  const text = line.trim();
  if (!/^at\s/.test(text)) return undefined;
  let body = text.slice(2).trimStart();
  if (body.endsWith(")")) body = body.slice(0, -1);
  const position = /:\d+:\d+$/.exec(body);
  if (!position) return undefined;
  body = body.slice(0, position.index);
  if (/^async\s/.test(body)) body = body.slice(5).trimStart();
  const open = /\s\(/.exec(body);
  if (open && open.index + 2 < body.length) body = body.slice(open.index + 2);
  return body || undefined;
}

/** The path of a stack frame's location: `at f (/p/a.js:1:2)`, `at /p/a.js:1:2`, `at async f (file:///p/a.js?x:1:2)`. */
function locationOf(line) {
  let loc = placeOf(line);
  if (!loc) return undefined;
  if (loc.startsWith("file://")) {
    try {
      loc = require("node:url").fileURLToPath(withoutQuery(loc, loc.lastIndexOf("/")));
    } catch {
      return undefined;
    }
  }
  return withoutQuery(loc, Math.max(loc.lastIndexOf("/"), loc.lastIndexOf("\\")));
}

/** The absolute path of the first stack frame that names a test file; undefined when there is none. */
function fileOfStack(stack, self) {
  for (const line of String(stack).split("\n")) {
    const loc = locationOf(line);
    if (!loc || loc.startsWith("node:") || loc.startsWith("internal/") || !/^(?:\/|[A-Za-z]:[\\/])/.test(loc)) continue;
    if (/[\\/]node_modules[\\/]/.test(loc) || loc === self) continue;
    if (TEST_FILE.test(loc) || /[\\/]__tests__[\\/].*\.[cm]?[jt]sx?$/.test(loc)) return loc;
  }
  return undefined;
}

/** True for a call of git: the program itself, or a shell command line that runs it. */
function isGitCall(file, args, shell) {
  if (typeof file !== "string") return false;
  if (shell || /\s/.test(file.trim())) return /(^|[\s;&|(])git(\s|$)/.test(file);
  const name = file.split(/[\\/]/).pop().replace(/\.exe$/i, "");
  return name === "git";
}

/** True when `server.listen(...args)` listens on a TCP port (also a random one). */
function listensOnPort(args) {
  const a = args[0];
  if (a === undefined || a === null || typeof a === "function") return true;
  if (typeof a === "number") return true;
  if (typeof a === "string") return /^\d+$/.test(a);
  if (typeof a === "object") return !("path" in a) && !("fd" in a) && "port" in a;
  return false;
}

function install(env) {
  const target = env && env.FACTORY_TEST_ACTIVITY_FILE;
  if (typeof target !== "string" || !require("node:path").isAbsolute(target)) return false;
  if (globalThis[GUARD]) return false;
  globalThis[GUARD] = true;
  const append = require("node:fs").appendFileSync;
  const cp = require("node:child_process");
  const net = require("node:net");
  const util = require("node:util");
  const self = __filename;
  let lines = 0;
  let broken = false;
  let depth = 0;

  const record = (kind) => {
    if (broken || lines >= MAX_LINES) return;
    const limit = Error.stackTraceLimit;
    let stack;
    try {
      Error.stackTraceLimit = 64;
      stack = new Error().stack;
    } finally {
      Error.stackTraceLimit = limit;
    }
    const file = fileOfStack(stack, self);
    if (!file) return;
    lines++;
    try {
      append(target, `${JSON.stringify({ file, kind, pid: process.pid })}\n`);
    } catch {
      broken = true;
    }
  };

  /** Wraps `orig`: records at the outermost call only, then calls it unchanged. */
  const wrap = (orig, describe) => {
    const wrapped = function (...args) {
      if (depth === 0) {
        try {
          const kind = describe(args);
          if (kind) record(kind);
        } catch {
          /* recording never matters more than the call */
        }
      }
      depth++;
      try {
        return orig.apply(this, args);
      } finally {
        depth--;
      }
    };
    for (const key of Reflect.ownKeys(orig)) {
      if (key === "length" || key === "name" || key === "prototype" || key === require("node:util").promisify.custom) continue;
      try {
        Object.defineProperty(wrapped, key, Object.getOwnPropertyDescriptor(orig, key));
      } catch {
        /* keep going */
      }
    }
    return wrapped;
  };

  const optionsOf = (args) => args.find((x) => x && typeof x === "object" && !Array.isArray(x));
  const processKind = (shellFn) => (args) => {
    const opts = optionsOf(args.slice(1));
    return isGitCall(args[0], args[1], shellFn || (opts && opts.shell)) ? "git" : "spawn";
  };
  const patch = (name, shellFn) => {
    if (typeof cp[name] !== "function") return;
    const wrapped = wrap(cp[name], processKind(shellFn));
    const custom = cp[name][util.promisify.custom];
    // The copied promisify.custom is read-only: it is replaced, not assigned.
    if (typeof custom === "function") {
      Object.defineProperty(wrapped, util.promisify.custom, { value: wrap(custom, processKind(shellFn)), configurable: true, writable: true });
    }
    cp[name] = wrapped;
  };
  // One call that cannot be patched does not stop the others.
  const attempt = (fn) => {
    try {
      fn();
    } catch {
      /* that call records nothing */
    }
  };
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "fork"]) attempt(() => patch(name, false));
  for (const name of ["exec", "execSync"]) attempt(() => patch(name, true));

  const original = net.Server.prototype.listen;
  const listen = wrap(original, (args) => (listensOnPort(args) ? "listen" : undefined));
  const replace = (proto) => {
    try {
      Object.defineProperty(proto, "listen", { value: listen, writable: true, configurable: true, enumerable: false });
    } catch {
      /* cannot be replaced: that server records nothing */
    }
  };
  replace(net.Server.prototype);
  // Some servers (http on recent Node versions) keep their own copy of net's listen.
  for (const name of ["http", "https", "tls"]) {
    try {
      const proto = require(`node:${name}`).Server.prototype;
      if (Object.prototype.hasOwnProperty.call(proto, "listen") && proto.listen === original) replace(proto);
    } catch {
      /* not there: nothing to patch */
    }
  }
  try {
    require("node:module").syncBuiltinESMExports();
  } catch {
    /* older Node: ESM imports keep the originals */
  }
  return true;
}

module.exports = { fileOfStack, isGitCall, listensOnPort, install };

try {
  install(process.env);
} catch {
  /* never fail a test process */
}
