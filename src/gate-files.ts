/**
 * The names and limits of the files of the security gate (#1721). No imports: the container code reads them too, and it must not
 * pull in the gate's decisions (which import the scanner code) — that made an import cycle.
 */

/** The folder of the gate in the run folder, the list it writes when it blocks, and the file the server keeps the acceptances in. */
export const GATE_DIR = "merge-gate";
export const BLOCKING_FILE = "blocking.json";
export const ACCEPTED_PATH = "logs/security-accepted.json";
/** The files the gate writes when a pass applies acceptances; named by their content and never changed. */
export const ACCEPTANCE_RECORD_RE = /^acceptance-[0-9a-f]{16}\.json$/;
/** The folder of the records the server writes when it accepts a finding (`logs/` is write-denied for agent steps). */
export const ACCEPT_RECORD_DIR = "logs";
export const GATE_FILE_MAX = 8_388_608;
export const BLOCKING_LIST_MAX = 5_000;
export const ACCEPTED_MAX = 5_000;
export const REASON_MAX = 500;
