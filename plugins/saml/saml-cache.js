/**
 * The cache that node-saml uses for the SAML plugin (#2056): request IDs (the requests this server sent) and assertion IDs (for
 * replay). Both maps are capped and drop entries by expiry. At the cap a new entry is refused with `onFull()`; a live entry is never
 * pushed out, so a flood can never make a replay possible. In memory only.
 */

/**
 * `now` gives milliseconds; `onFull()` gives the error thrown at a cap. `maxRememberMs` is the longest time an assertion ID is kept
 * (an assertion that would have to be kept longer is refused).
 */
export function createSamlCache({ now, maxRequests, maxAssertions, requestMs, maxRememberMs, onFull }) {
  const requests = new Map(); // id -> { value, until }
  const assertions = new Map(); // key -> until

  function dropExpired() {
    const t = now();
    for (const [k, r] of requests) if (r.until <= t) requests.delete(k);
    for (const [k, until] of assertions) if (until <= t) assertions.delete(k);
  }

  return {
    async saveAsync(key, value) {
      dropExpired();
      if (!requests.has(key) && requests.size >= maxRequests) throw onFull();
      requests.set(key, { value, until: now() + requestMs });
      return { value, createdAt: now() };
    },
    async getAsync(key) {
      const r = requests.get(key);
      if (!r) return null;
      if (r.until <= now()) {
        requests.delete(key);
        return null;
      }
      return r.value;
    },
    async consumeAsync(key) {
      const r = requests.get(key);
      if (!r) return null;
      requests.delete(key);
      return r.until <= now() ? null : r.value;
    },
    async removeAsync(key) {
      if (key === null) return null;
      const r = requests.get(key);
      requests.delete(key);
      return r ? r.value : null;
    },
    /** True when stored; false when the key is already present and live. Throws at the cap or for an expiry that is too far away. */
    async saveIfAbsentAsync(key, _value, expiresAtMs) {
      dropExpired();
      const t = now();
      if (!Number.isFinite(expiresAtMs) || expiresAtMs - t > maxRememberMs) throw onFull();
      if (assertions.has(key)) return false;
      if (assertions.size >= maxAssertions) throw onFull();
      assertions.set(key, Math.max(expiresAtMs, t + 1));
      return true;
    },
    sizes() {
      return { requests: requests.size, assertions: assertions.size };
    },
  };
}
