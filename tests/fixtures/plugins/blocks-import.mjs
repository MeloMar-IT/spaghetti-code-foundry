// Blocks the event loop while it is imported, without using CPU.
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
export function register() {}
