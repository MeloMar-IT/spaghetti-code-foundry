/** Pure helper for the watcher manager: the label of the issue watcher of a repository that builds its stories. */
export function buildLabelFor(watchers: { enabled: boolean; source: string; github_repo: string; flow: string; label: string }[], repo: string): string | undefined {
  const mine = watchers.filter((w) => w.enabled && w.source === "issues" && w.github_repo.toLowerCase() === repo.toLowerCase());
  return (mine.find((w) => w.flow === "issue-gitflow" || w.flow === "default") ?? mine[0])?.label;
}
