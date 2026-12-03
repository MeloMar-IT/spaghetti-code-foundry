import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Every path below the folders with its size and change time; folders by name only. Equal lists: nothing was written. */
export function folderSnapshot(...roots: string[]): string[] {
  return roots.flatMap((root) =>
    (readdirSync(root, { recursive: true }) as string[]).sort().map((p) => {
      const s = lstatSync(join(root, p));
      return `${join(root, p)} ${s.size} ${s.mtimeMs}`;
    }),
  );
}
