// For the API and the tests; the browser never loads it.
export type RoleName = 'viewer' | 'operator' | 'manager' | 'admin';
export interface Right { id: string; role: RoleName; locked?: boolean; group: string; name: string; what: string; api: string[] }
export const ROLES: readonly RoleName[];
export const ROLE_TH: Record<RoleName, string>;
export const RIGHTS: Right[];
export const KEY_RIGHTS: string[];
export function defaultsOf(role: RoleName): string[];
export function rightsOf(member: { role: RoleName; allow: string[]; deny: string[] }): string[];
export function differences(role: RoleName, rights: string[]): { allow: string[]; deny: string[] };
export function nameOf(id: string): string;
