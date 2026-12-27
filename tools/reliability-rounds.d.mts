// Types of tools/reliability-rounds.mjs, for the TypeScript tests (see tools/plan-security.d.mts for the same pattern).
export const FIX_ROUNDS: number;
export const AUTO_MAX: number;
export const AUTO_DEFAULTS_MARK: string;

export interface Finding { id: string; severity: string; text: string; blocking: boolean }
export interface FixRounds {
  used: number; granted: number; keys: string[]; auto: number; askedFor: number[];
  passed: Finding[]; filed: Record<string, string>; notedFor: number[]; passedReview?: number;
  replay?: { choice: string; next: string; review: number }; again?: { review: number; count: number };
}
export interface RoundsState { rounds?: unknown[]; fixRounds?: FixRounds }
export interface RoundsIo {
  login(): string | undefined;
  list(): { issues: Array<{ url: string; body: string; state: string; author?: string; number?: number }>; complete: boolean };
  create(a: { title: string; body: string }): string;
  comments(): Array<{ body: string; viewerDidAuthor?: boolean }>;
  note(text: string): void;
  save(): void;
}

export function fixRoundsOf(state: RoundsState): FixRounds;
export function cleanFixRounds(x: unknown): FixRounds;
export function countRound(state: RoundsState, env: Record<string, string | undefined>): boolean;
export function roundsUsedUp(state: RoundsState): boolean;
export function grantAfterDispute(state: RoundsState): void;
export function placeOf(text: string): string | undefined;
export function roundsQuestion(state: RoundsState, review: number, open: Finding[]): { id: string; kind: string; review: number; findings: Finding[]; posted: boolean; person: boolean };
export function askAgain(state: RoundsState, review: number): void;
export function isRoundsId(id: string, review: number): boolean;
export function roundsComment(q: unknown, env: Record<string, string | undefined>, safeText: (t: string) => string): string;
export function readChoice(answers: Array<{ body: string; login?: string; own?: boolean }>, o: { person?: boolean; permission: (login: string) => boolean }): { choice: "A" | "B" | "C"; by: "auto" | "owner" } | undefined;
export function mayWrite(text: string | undefined): boolean;
export function applyChoice(state: RoundsState, q: { review: number; findings: Finding[] }, c: { choice: "A" | "B" | "C"; by: "auto" | "owner" }): void;
export function followUpIssue(f: Finding, o: { issue?: string; runId?: string }, safeText?: (t: string) => string): { title: string; body: string; marker: string };
export function passOver(state: RoundsState, io: RoundsIo, o: { issue?: string; runId?: string; safeText?: (t: string) => string; first?: string }): { lines: string[] };
export interface FollowUpIo {
  login(): string | undefined;
  list(): ReturnType<RoundsIo["list"]>;
  create(a: { title: string; body: string }): string;
  save(): void;
}
export function followUpStoryMarker(runId: string): string;
export function makeFollowUpStory(state: { followup?: unknown }, pending: { title: string; body: string }, io: FollowUpIo, o: { runId?: string }): string;
