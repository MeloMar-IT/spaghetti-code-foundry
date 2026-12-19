export interface FlowOutput { name: string; path: string; label: string; text: string }
export interface OutputIo {
  writeFile(path: string, text: string): void;
  rename(from: string, to: string): void;
  syncDir(dir: string): void;
  remove(path: string): void;
  list(dir: string): string[];
  alive(pid: number): boolean;
}
export const TEMP_RE: RegExp;
export function packProblem(root: string): string | undefined;
export const MARKER: string;
export const realIo: OutputIo;
export function tempPathOf(path: string, pid: number): string;
export function validateOutputs(outputs: readonly FlowOutput[]): void;
export function leftoverTemps(dirs: readonly string[], io?: OutputIo): string[];
export function unfinished(dirs: readonly string[], io?: OutputIo): string[];
export function commitOutputs(outputs: readonly FlowOutput[], io?: OutputIo, pid?: number): { written: string[]; removed: string[]; resumed: boolean };
