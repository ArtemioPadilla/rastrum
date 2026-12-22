/** Scopes a user can choose for an rst_* token (tokens pages, spec 14). */
export const TOKEN_SCOPES = ['observe', 'identify', 'export', 'status', 'admin'] as const;
export type TokenScope = typeof TOKEN_SCOPES[number];

/**
 * No longer offered and checked by nothing; still accepted so tokens and
 * scripts that carry it keep working.
 */
export const RETIRED_SCOPES = ['read_all'] as const;
