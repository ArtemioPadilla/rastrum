/**
 * Accounts made with a magic link or a code before 2026-12-23 were given the
 * part of their email before the @ as their name. The edit form tells the
 * person where it came from, for their own account only: the session already
 * holds their email and what the provider sent. Nothing is changed for them.
 */
export const NAME_FROM_EMAIL_GUIDE = 'name-from-email';

export function nameLooksTakenFromEmail(
  displayName: string | null | undefined,
  email: string | null | undefined,
  meta: Record<string, unknown> | null | undefined,
): boolean {
  if (!displayName || !email) return false;
  const at = email.indexOf('@');
  if (at <= 0 || displayName !== email.slice(0, at)) return false;
  const m = meta ?? {};
  return !['full_name', 'name', 'user_name'].some((k) => typeof m[k] === 'string' && m[k] !== '');
}
