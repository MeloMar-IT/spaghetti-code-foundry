// Types of tools/rule-fix.mjs for the tests (the same pattern as tools/plan-security.d.mts). A result is either its fields or a `reason`.
export const VERSION_FILES: readonly string[];
export const RULE_FIX_BUDGET_MS: number;
export function versionBump(finding: unknown): { file?: string; version?: string; reason?: string };
export function setVersion(name: string, text: string, version: string): { text?: string; old?: string; reason?: string };
export function safeWrite(
  cwd: string,
  abs: string,
  state: { exists: false } | { exists: true; link: string } | { exists: true; content: string | Buffer; mode: number },
  afterCheck?: () => void,
): void;
export class RestoreError extends Error {}
export function ruleFix(
  env: Record<string, string | undefined>,
  runDir: string,
  cwd: string,
  deps?: {
    detect?: (kind: string) => string;
    run?: (
      cmd: string,
      options: { timeoutMs: number; env: Record<string, string>; cwd: string; logFile: string; onStart?: (pid: number) => void },
    ) => Promise<{ status: number; timedOut: boolean }>;
    hooks?: { afterRestore?: () => void; afterIndex?: () => void; beforeManifest?: () => void };
    groupAlive?: (pid: number) => boolean;
  },
): Promise<{ text: string; next: "fix" | "none"; left: unknown[]; changed: boolean }>;
export function hasVersion(name: string, text: string, version: string): boolean;
export function staticCommand(env: Record<string, string | undefined>, runDir: string, detect: (kind: string) => string): string;
export function testCommand(env: Record<string, string | undefined>, detect: (kind: string) => string): string;
export function runCommand(
  cmd: string,
  options: { timeoutMs: number; env: Record<string, string>; cwd: string; logFile: string },
  deps?: {
    spawn?: (command: string, args: string[], options: object) => unknown;
    setTimer?: (fn: () => void, ms: number) => unknown;
    clearTimer?: (timer: unknown) => void;
    kill?: (pid: number, signal: string) => void;
  },
): Promise<{ status: number; timedOut: boolean }>;
