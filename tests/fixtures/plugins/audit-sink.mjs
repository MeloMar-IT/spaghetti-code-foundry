// A fake audit sink: keeps every line it gets in globalThis.__scfAuditLines.
export function register(api) {
  api.auditSink({
    name: "fixture",
    send(lines) {
      (globalThis.__scfAuditLines ??= []).push(...lines);
      return true;
    },
  });
}
