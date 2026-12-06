/** Says whether the service answers. The watcher restarts a service that is "down". */
export async function checkHealth(url) {
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(200) });
    return res.ok ? "up" : "down";
  } catch {
    return "down";
  }
}
