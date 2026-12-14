export type TagPlan =
  | { skip: true; reason: string }
  | { skip: false; mode: "release" | "weekly"; version: string; publishTag: string; movingTag: string; sourceTag: string };
export interface ScanFinding { target: string; id: string; severity: string; pkg: string; installed: string; fixed: string }
export interface Io {
  env: Record<string, string | undefined>;
  input: string;
  out: (s: string) => void;
  err: (s: string) => void;
}
export const SEVERITIES: readonly string[];
export function releaseVersions(text: string): string[];
export function dateStamp(d: Date): string;
export function imageTags(o: { event: string; ref: string; tags: string; now: Date }): TagPlan;
export function tagsMain(o: Io & { now: Date }): number;
export function validateReport(report: unknown): string | null;
export function findings(report: unknown): ScanFinding[];
export function blocking(list: readonly ScanFinding[]): ScanFinding[];
export function scanMain(o: Io): number;
export function classify(o: { code: string | undefined; output: string }): "yes" | "no" | "error";
export function movePlan(o: { mode: string; publishDigest: string; movingDigest: string }): "move" | "keep" | "fail";
export function moveMain(o: Io): number;
