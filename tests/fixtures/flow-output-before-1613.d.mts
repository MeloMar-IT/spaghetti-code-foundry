import type { FlowOutput, OutputIo } from "../../scripts/flow-output.mjs";

export function commitOutputs(outputs: readonly FlowOutput[], io?: OutputIo, pid?: number): { written: string[]; removed: string[]; resumed: boolean };
