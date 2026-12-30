export interface DockerResult { code: number; stdout: string; stderr: string }
export const CHECK_REPO: string;
export const CHECK_STEPS: readonly string[];
export const CHECK_FLOW: string;
export const DOCKER_TIMEOUT_MS: number;
export const SERVICE_READY_MS: number;
export const RUN_TIMEOUT_MS: number;
export const STOP_WAIT_MS: number;
export function leftoverArgs(installId: string, runId: string): { containers: string[]; networks: string[] };
export function leftoverProblems(ps: DockerResult, net: DockerResult): string[];
export function runProblems(summary: { status: string; reason?: string; history: { id: string; ok: boolean }[] }): string[];
export function serviceLogProblems(log: string, runId: string): string[];
export function cleanupTargets(ps: string, net: string): { containers: string[]; networks: string[] };
export function isServiceProcess(cmdline: string, environ?: string, home?: string): boolean;
export function dockerCall(args: string[], timeoutMs?: number): Promise<DockerResult>;
export function main(o: { argv: string[]; platform: string; out: (s: string) => void; err: (s: string) => void }): Promise<number>;
