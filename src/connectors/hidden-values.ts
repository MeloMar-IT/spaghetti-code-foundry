/**
 * The values a process keeps out of its logs and answers (#1855): `active` ones (open brokers and routes) are kept until they
 * are retired, however many there are; `retired` ones (closed) are limited to the newest `limit`. Pure, no I/O.
 */
export interface HiddenValues {
  /** Makes a value active: it is hidden until it is retired. */
  hide(value: string): void;
  /** Moves an active value to the retired ones; a value that is not active does nothing. */
  retire(value: string): void;
  /** Every hidden value, for the redactor. Reads the sets as they are; copies nothing. */
  values(): Generator<string>;
}

export function createHiddenValues(limit: number): HiddenValues {
  const active = new Set<string>();
  const retired = new Set<string>();
  return {
    hide(value) {
      retired.delete(value);
      active.add(value);
    },
    retire(value) {
      if (!active.delete(value)) return;
      retired.add(value);
      while (retired.size > limit) {
        const oldest = retired.values().next();
        if (oldest.done) break;
        retired.delete(oldest.value);
      }
    },
    *values() {
      yield* active;
      yield* retired;
    },
  };
}
