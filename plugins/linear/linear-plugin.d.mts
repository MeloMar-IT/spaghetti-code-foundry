import type { LinearOptions } from "./linear-source.mjs";

export { createLinearSource } from "./linear-source.mjs";
export const version: string;
export const apiVersion: string;
export const DEFAULT_API_URL: string;
export const needs: { settings: string[]; secrets: { option: string }[]; hosts: (string | { option: string })[] };
export function parseLinearOptions(raw: unknown): LinearOptions & { tokenSecret: string };
export function register(api: unknown): void;
