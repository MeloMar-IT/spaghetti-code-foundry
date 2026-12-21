# Security review checks

- Is input validated at the boundary, with limits on size?
- Is identity set by the repository's authentication framework, with the session or token validated and invalid or expired credentials rejected?
- Is permission checked on the server for each request and object, denying by default?
- Is any secret in code, tests, logs or responses?
- Is a shell command, SQL query or path built from untrusted text? Is path containment separator-aware (not a bare prefix), with symlinks (real paths) and the check-then-use race handled? For a write, is the target checked before it is created or truncated?
- Is untrusted data deserialised into objects?
- Does a test cover a refused case?
- Report a real problem as `[high]` when untrusted input reaches a shell, query, path or deserialiser, or an authentication or permission check is missing; otherwise `[medium]`.
