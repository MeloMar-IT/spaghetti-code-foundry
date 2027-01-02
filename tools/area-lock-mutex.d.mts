export function pidAlive(pid: number): boolean;
export function writeWhole(file: string, text: string, tmp?: string): void;
export type MutexOptions = {
  staleMs?: number;
  waitMs?: number;
  stepMs?: number;
  afterJudge?: () => void | Promise<void>;
  clock?: { now?: () => number; sleep?: (ms: number) => Promise<void> };
  isAlive?: (pid: number) => boolean;
};
export function withMutex<T>(m: string, fn: () => T | Promise<T>, opts?: MutexOptions): Promise<T>;
