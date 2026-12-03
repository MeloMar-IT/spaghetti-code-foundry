/** The start-up stages of the server, in order. A supervisor checks only their form, not this list. */
export const START_STAGES = ["boot", "skills", "plugins", "sweep", "sign-in", "index", "watchers", "listen", "confirm"] as const;
export type StartStage = (typeof START_STAGES)[number];

/** How often the server says that it is still starting. */
export const BEAT_MS = 5_000;

export interface StartProgress {
  stage(s: StartStage): void;
  /** The start is over: no more messages. */
  done(): void;
}

/**
 * Inside a server under a guarding supervisor: sends each stage, and a beat every `everyMs` until done().
 * A start that blocks the event loop sends no beats. Never throws and never keeps the process alive.
 */
export function startProgress(o: { env?: NodeJS.ProcessEnv; send?: (m: object) => void; everyMs?: number } = {}): StartProgress {
  const guarded = (o.env ?? process.env).FACTORY_START_GUARD === "1" && !!process.send && process.connected;
  const send = o.send ?? (guarded ? (m: object) => {
    // the callback takes a send error, which would otherwise be an "error" event
    if (process.connected) process.send!(m, undefined, undefined, () => {});
  } : undefined);
  let timer: NodeJS.Timeout | undefined;
  let over = !send;
  const tell = (m: object) => {
    try {
      send!(m);
    } catch {
      // a lost message must not stop the start
    }
  };
  return {
    stage: (stage) => {
      if (over) return;
      tell({ type: "stage", stage });
      timer ??= setInterval(() => tell({ type: "beat" }), o.everyMs ?? BEAT_MS).unref();
    },
    done: () => {
      over = true;
      clearInterval(timer);
    },
  };
}
