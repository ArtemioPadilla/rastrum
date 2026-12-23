/**
 * Whether an observation gets a public card. The card is read with the
 * service role and served to anyone, so it applies the signed-out reader's
 * row gate itself: a fully withheld species, a row not yet synced, a row
 * moderators hid, or an observer whose profile is private (approved
 * followers only) gets the same 404 as a missing observation.
 */
export interface CardRow {
  obscure_level?: string | null;
  sync_status?: string | null;
  hidden?: boolean | null;
  observer_profile?: string | null;
}

export function cardShown(row: CardRow): boolean {
  if (row.obscure_level === 'full') return false;
  if (row.sync_status !== 'synced') return false;
  if (row.hidden) return false;
  if (row.observer_profile === 'private') return false;
  return true;
}
