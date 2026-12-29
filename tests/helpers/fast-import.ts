import { spawnSync } from "node:child_process";

// Builds many commits in a bare repository with one `git fast-import` (a test file builds its history once, in beforeAll).
// Each commit has the full list of its files (deleteall first), a first parent and more parents, all named by the branch they
// were committed on (refs/heads/<ref>).
export class FastImport {
  private readonly text: string[] = [];
  private readonly marks = new Map<string, number>();
  private n = 0;

  commit(ref: string, files: Record<string, string>, parents: string[] = []): this {
    const mark = ++this.n;
    const lines = [`commit refs/heads/${ref}`, `mark :${mark}`, "committer t <t@t> 1700000000 +0000", "data 1", "x"];
    parents.forEach((p, i) => {
      const m = this.marks.get(p);
      if (m === undefined) throw new Error(`unknown parent ${p}`);
      lines.push(`${i === 0 ? "from" : "merge"} :${m}`);
    });
    lines.push("deleteall");
    this.text.push(lines.join("\n") + "\n");
    for (const [path, content] of Object.entries(files)) {
      this.text.push(`M 100644 inline ${path}\ndata ${Buffer.byteLength(content)}\n${content}\n`);
    }
    this.text.push("\n");
    this.marks.set(ref, mark);
    return this;
  }

  /** Runs fast-import in `repo` (an existing repository). */
  run(repo: string): void {
    const r = spawnSync("git", ["fast-import", "--quiet"], { cwd: repo, input: this.text.join(""), timeout: 30_000 });
    if (r.status !== 0) throw new Error(`fast-import failed: ${String(r.stderr)}`);
  }
}
