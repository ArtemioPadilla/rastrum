/**
 * Whether a karma threshold stands between a person and a privilege.
 * Mirrors has_karma_privilege() in the schema: a threshold of 0 (or less)
 * is no gate at all, so karma below zero still passes.
 */
export function belowKarmaGate(minKarma: number, karma: number): boolean {
  return minKarma > 0 && karma < minKarma;
}
