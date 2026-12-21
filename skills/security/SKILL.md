---
name: security
description: "Security rules: input validation, sign-in and permissions, secrets, injection (shell, SQL, path), deserialisation. Use for code that handles input; not docs."
metadata:
  budget-planner-chars: "160"
  budget-coder-tokens: "1500"
  budget-reviewer-tokens: "600"
---

# Security

## When this applies

- Use it when the change takes input from outside, checks identity or access, handles secrets, builds commands, queries or paths, or reads serialised data.
- Do not use it for docs-only work.

## Follow the repository first

- Its `SECURITY.md`, `CLAUDE.md` and `AGENTS.md` rules come first and win where they are stricter.
- Use the validation, authentication and query libraries the repository already has. Do not add a dependency.

## Input validation

- Validate at the boundary: allow-list the shape, type, length and range. Reject bad input; do not repair it.
- Bound the size of bodies, uploads and lists.
- Treat everything from outside as untrusted: requests, files, environment, tool and model output.

## Sign-in and permissions

- Authentication: reuse the repository's authentication framework; never write your own.
- Validate the session or token (signature, expiry, audience) before trusting an identity.
- Reject invalid, expired or missing credentials with a generic error.
- Authorisation: check on the server for every request and every object. Deny by default.
- Never trust an id, role or flag sent by the client.

## Secrets

- Keep secrets out of code, tests, logs, errors and responses. Read them from the environment or a secret store.
- Mask them in logs. Make random tokens with the platform's crypto, not a general random function.
- Compare secrets in constant time.

## Injection: shell, SQL and paths

- Shell: pass arguments as a list and start no shell. Pass untrusted text through environment variables.
- SQL: use parameterised queries; never build a query from strings.
- Output: escape for its context (HTML, shell, log line).
- Paths: resolve the path, then test containment with the separator: equal to the root, or starts with the root plus the separator. A bare string prefix also matches a sibling folder such as `root-evil`.
- Reject `..` and absolute paths. Compare real paths, so a symlink cannot lead out of the root.
- Avoid the race between check and use: for reads, open the file, check the handle (real path, containment) and read through that handle.
- For writes, check containment before the file is created or truncated, then write through that same validated handle. Never open with truncation or creation before the check.

## Unsafe deserialisation

- Do not turn untrusted data into native objects. Parse it into plain data and validate it.
- Read YAML in safe mode. Never run `eval` or dynamic code from data.

## TypeScript and Node.js

- Use `execFile` or `spawn` with an argument array and no `shell: true`; avoid `exec` with template strings.
- A `JSON.parse` result is `unknown` until validated with the repository's validator.
- Guard merges against prototype pollution (`__proto__`, `constructor`, `prototype` keys).
- Paths: `path.resolve`, then `path.relative` or a test with the root plus `path.sep`; use `fs.realpath` for symlinks.
- Use `crypto.randomBytes` or `randomUUID`, not `Math.random`; compare with `crypto.timingSafeEqual`.

## Java

- Use `PreparedStatement` or bound named parameters; never concatenate SQL or JPQL.
- Use `ProcessBuilder` with a list of arguments; no `sh -c`.
- No `ObjectInputStream` on untrusted data; if unavoidable, use an `ObjectInputFilter` allow-list.
- Turn off external entities and DTDs in XML parsers.
- Paths: `normalize()` does not resolve symlinks. Use `toRealPath()` and `startsWith` on `Path`, not on strings.
- Use `SecureRandom` and `MessageDigest.isEqual`; use Bean Validation where the project has it.

## Tests

- Test each refused case: bad input, missing or expired credentials, missing permission, path escape (sibling folder, symlink), injection text kept as plain data.
- Use obvious placeholders in fixtures, never real secrets.

## Say what you did

- Name in the summary which areas applied and how each is covered.
