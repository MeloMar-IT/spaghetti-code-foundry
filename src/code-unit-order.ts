/**
 * Order strings by UTF-16 code unit: the same order as `sort()` without a compare function, said out loud.
 * Use it where a sorted list is stored, hashed or compared; `localeCompare` gives another order.
 */
export const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
