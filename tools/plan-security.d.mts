export const SECURITY_CATEGORIES: readonly string[];
export function parsePlanSecurity(text: string): { state: "missing" | "none" | "risks" | "empty"; risks: string[] };
export function requestsSecuritySkill(text: string): boolean;
export function securityLine(text: string): string;
