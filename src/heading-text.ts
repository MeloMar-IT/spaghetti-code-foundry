/**
 * The text of a Markdown heading without the closing `#`s: `rest` is what follows the opening marker.
 * `spaces` matches the trailing blanks (the lookbehind keeps it linear on long runs).
 */
export function headingText(rest: string, spaces: RegExp = /(?<!\s)\s+$/): string {
  return rest.replace(spaces, "").replace(/(?<!#)#+$/, "").replace(spaces, "");
}

/** The characters `.` does not match: a heading text holds none. */
export const LINE_END = /[\n\r\u2028\u2029]/;
