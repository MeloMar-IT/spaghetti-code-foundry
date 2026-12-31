export const INT64_MAX: bigint;
export interface ParsedSize { found: boolean; files?: string; lines?: string }
export interface BuildLimitsArg { maxFiles?: string | number; maxLines?: string | number }
export interface SizeLimits { smallFiles: number; smallLines: number; normalFiles: number; normalLines: number; maxFiles: string | number; maxLines: string | number }
export type StorySizeResult = { size: "small" | "normal" | "large" | "split" } | { size: "unknown"; reason: string };
export function parseSizeLine(text: string): ParsedSize;
export function isOver(count: string | undefined, max?: string | number): boolean;
export function overLimits(size: ParsedSize, limits: BuildLimitsArg): boolean;
export function storySize(size: ParsedSize, limits: SizeLimits): StorySizeResult;
export function isMechanical(text: string): boolean;
