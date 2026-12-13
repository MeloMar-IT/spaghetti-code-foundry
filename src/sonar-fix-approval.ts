// The approval record of the SonarQube fix loop (#1418). The verdict step writes it before it prints "GOOD: <commit>", so that the
// finding state that goes with the approved commit and the state before it are both on disk. A later reader settles it: when the engine
// recorded the commit, the "after" side counts, otherwise the "before" side. The commit itself never comes from here.
import { isSonarObject } from "./sonar-check.js";
import { type FixAnchors, type FixState, parseFinding, stateFrom } from "./sonar-fix.js";
import type { SonarListedFinding } from "./sonar-scan.js";

export const APPROVAL_FILE = "approval.json";

export interface FixSide {
  state: FixState;
  /** The scan of the last accepted commit; null: there was none. */
  accepted: SonarListedFinding[] | null;
}

export interface FixApproval {
  version: 1;
  branch: string;
  commit: string;
  before: FixSide;
  after: { state: FixState; accepted: SonarListedFinding[] };
}

export const approvalContent = (a: Omit<FixApproval, "version">): string => `${JSON.stringify({ version: 1, ...a })}\n`;

/** The content of accepted.json. */
export const acceptedContent = (findings: readonly SonarListedFinding[]): string => `${JSON.stringify({ version: 1, findings })}\n`;

function findingList(v: unknown): SonarListedFinding[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: SonarListedFinding[] = [];
  for (const raw of v as unknown[]) {
    const f = parseFinding(raw);
    if (!f) return undefined;
    out.push(f);
  }
  return out;
}

export function parseApproval(text: string): FixApproval | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (!isSonarObject(doc) || doc.version !== 1 || typeof doc.branch !== "string" || doc.branch === "") return undefined;
  if (typeof doc.commit !== "string" || !/^[0-9a-f]{40}$/.test(doc.commit)) return undefined;
  if (!isSonarObject(doc.before) || !isSonarObject(doc.after)) return undefined;
  const beforeState = stateFrom(doc.before.state);
  const afterState = stateFrom(doc.after.state);
  const afterAccepted = findingList(doc.after.accepted);
  const beforeAccepted = doc.before.accepted === null ? null : findingList(doc.before.accepted);
  if (!beforeState || !afterState || !afterAccepted || beforeAccepted === undefined) return undefined;
  return {
    version: 1,
    branch: doc.branch,
    commit: doc.commit,
    before: { state: beforeState, accepted: beforeAccepted },
    after: { state: afterState, accepted: afterAccepted },
  };
}

/** Which side counts, from the anchors the engine recorded: "drop" for a record of another branch or without anchors. */
export function approvalSide(a: FixApproval, at: FixAnchors | undefined): "after" | "before" | "drop" {
  if (!at || at.branch !== a.branch) return "drop";
  return at.good === a.commit ? "after" : "before";
}
