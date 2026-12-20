/**
 * The localStorage key supabase-js persists the session under. A leaf module
 * with no imports so Node-side code (the Playwright auth fixture) can share
 * it with the browser client: the fixture once wrote `sb-<ref>-auth-token`,
 * a key this client never reads, so every "signed-in" e2e test ran signed out.
 */
export const SUPABASE_AUTH_STORAGE_KEY = 'rastrum-auth-v1';
