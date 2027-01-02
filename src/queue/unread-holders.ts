/**
 * Holder checks for a queued resume that waits for another run (#2208, #2211).
 * A holder whose record cannot be read keeps the wait and is reported once per failure period:
 * a successful read ends the period. The error text is never logged, because a parse error can quote file content.
 */
export class UnreadHolders {
  /** Key "job\nholder" -> job, for each failure already reported in this failure period. */
  private reported = new Map<string, string>();

  constructor(
    private readonly report: (line: string) => void,
    private readonly isQueued: (runId: string) => boolean,
  ) {}

  /**
   * Does the holder still work? `read` returns its record, or undefined when it is in no runs folder.
   * A read that throws keeps the wait (true) and is reported once per failure period.
   */
  holds(runId: string, holder: string, read: () => { status: string } | undefined): boolean {
    const key = `${runId}\n${holder}`;
    try {
      const record = read();
      this.reported.delete(key);
      return record?.status === "running";
    } catch (e) {
      this.reportFailure(key, runId, holder, e);
      return true;
    }
  }

  private reportFailure(key: string, runId: string, holder: string, e: unknown): void {
    try {
      if (this.reported.has(key)) return;
      for (const [k, job] of this.reported) if (!this.isQueued(job)) this.reported.delete(k);
      this.reported.set(key, runId);
      const reason = e instanceof SyntaxError ? "its run.json cannot be parsed" : `${errorCode(e)} on its run folder or run.json`;
      this.report(`✘ the resume of ${runId} waits for run ${holder}: ${reason}; it keeps waiting until a later check reads it`);
    } catch {
      // reporting must never break the queue
    }
  }
}

function errorCode(e: unknown): string {
  return e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : "an unknown error";
}
