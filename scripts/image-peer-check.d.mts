export const TIMEOUT_MS: number;
export const MAX_BODY: number;
export interface PeerAnswer { status: number; body: string }
export function peerArgs(argv: string[]): { address: string; port: number } | undefined;
export function peerVerdict(status: number, body: string): { code: number; message: string };
export function httpRequest(address: string, port: number, deps?: {
  get?: (options: unknown, cb: (res: any) => void) => any;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (t: unknown) => void;
  timeoutMs?: number;
}): Promise<PeerAnswer>;
export function main(o: {
  argv: string[];
  request?: (address: string, port: number) => Promise<PeerAnswer>;
  out: (s: string) => void;
  err: (s: string) => void;
}): Promise<number>;
