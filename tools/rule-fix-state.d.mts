// Types of tools/rule-fix-state.mjs for the tests.
export const STATE_DIR: string;
export const MANIFEST: string;
export function sha256(buf: Buffer | string): string;
export function findingsDigest(runDir: string): string;
export function checkManifest(data: unknown): string;
export function writeManifest(dir: string, data: unknown): void;
export function readManifest(dir: string): unknown;
export function readCopy(dir: string, name: string, hash: string): Buffer;
export function clearManifest(dir: string): void;
export function removeRecord(dir: string): void;
