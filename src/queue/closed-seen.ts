/** Issues a watcher saw closed, in this process (#1261): shared by every watcher, so a check that read its issue list earlier leaves an issue closed since alone. */

const MAX_ENTRIES = 5000;
let counter = 0;
let evictedUpTo = 0; // the newest counter value of an entry that was dropped
const seen = new Map<string, number>();

const keyOf = (repo: string, issue: number): string => `${repo}#${issue}`;

/** The current counter: a check takes it before it reads its issue list. */
export function closedMark(): number {
  return counter;
}

/** Remember that the issue was seen closed now. The oldest entry goes when there are too many. */
export function noteSeenClosed(repo: string, issue: number): void {
  counter += 1;
  const key = keyOf(repo, issue);
  seen.delete(key);
  seen.set(key, counter);
  if (seen.size > MAX_ENTRIES) {
    const oldest = seen.entries().next().value;
    if (oldest) {
      seen.delete(oldest[0]);
      evictedUpTo = Math.max(evictedUpTo, oldest[1]);
    }
  }
}

/** Was the issue seen closed after `mark`? A mark older than a dropped entry cannot tell, so it counts as yes (it fails closed). */
export function seenClosedAfter(repo: string, issue: number, mark: number): boolean {
  if (mark < evictedUpTo) return true;
  return (seen.get(keyOf(repo, issue)) ?? 0) > mark;
}
