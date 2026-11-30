import { loadUpdateState, short, updateFile, updateState } from "./self-update-state.js";

export const UPDATE_USAGE = "usage: scf update retry [<commit>]";

const BROKEN = "self-update.json in the data folder could not be read; nothing was changed. See the self-update section of the user guide.";

/**
 * `scf update retry [<commit>]`: clears the failed mark of the failed commit, so that self-update builds, tests and installs it
 * again. Returns the exit code. Every check happens while the record is locked; a refusal changes nothing.
 */
export function updateCommand(args: string[], o: { file?: string; lockWaitMs?: number } = {}, out: (line: string) => void = console.log): number {
  const [sub, wanted, ...rest] = args;
  if (sub !== "retry" || rest.length) throw new Error(UPDATE_USAGE);
  const file = o.file ?? updateFile();
  let code = 1;
  let text = BROKEN;
  const refuse = (line: string) => {
    text = line;
    return false;
  };
  try {
    if (loadUpdateState(file).broken) return out(BROKEN), 1;
    updateState((s) => {
      const f = s.failed;
      if (!f) {
        code = 0;
        return refuse("No update has failed; there is nothing to try again.");
      }
      if (f.backOk === false) return refuse(`The Foundry could not go back after the update to ${short(f.commit)}. Repair the checkout first; nothing was changed.`);
      if (s.pending) return refuse("An install is not finished yet; nothing was changed. Try again when it is.");
      if (wanted !== undefined && !(/^[0-9a-f]{7,40}$/i.test(wanted) && f.commit.startsWith(wanted.toLowerCase()))) {
        return refuse(`The failed update is ${short(f.commit)}, not the commit you gave (give at least 7 characters of it); nothing was changed.`);
      }
      const started = f.stage === "start" || f.stage === "apply";
      s.failed = undefined;
      if (s.tested?.commit === f.commit) s.tested = undefined;
      if (s.retry?.commit === f.commit) s.retry = undefined;
      // the supervisor that runs now may be an older one, which would not guard this commit again
      if (started) s.needsSupervisor = f.commit;
      code = 0;
      text = `The update to ${short(f.commit)} is tried again: self-update builds, tests and installs it at its next check (within 5 minutes).`
        + (started ? " If you did not stop and start the Foundry since this self-update change, do that once; until then the update waits." : "");
    }, file, o.lockWaitMs);
  } catch {
    return out("self-update.json could not be changed (another process is writing it, or it cannot be written); nothing was changed. Try again."), 1;
  }
  // said only now: the record is written
  out(text);
  return code;
}
