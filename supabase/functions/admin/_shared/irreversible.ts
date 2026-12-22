/**
 * Catalogue of "irreversible" admin actions that benefit from the
 * two-person rule. Used by proposal-create to validate that a proposal
 * is being filed for an op that's actually in the catalogue, and by the
 * console UI to decide whether the "Require approval" toggle is shown.
 *
 * Adding to this set is forward-compatible — existing direct-call paths
 * are not blocked unless the enforce_two_person_irreversible flag is on.
 * Every handler that declares `irreversible: true` must be listed here,
 * and src/components/ConsoleSlideOver.astro mirrors the list; both are
 * checked by tests/unit/console-admin-actions.test.ts.
 */
export const IRREVERSIBLE_OPS = [
  'role.revoke',
  'user.ban',
  'observation.hide',
  'badge.revoke',
  'user.merge',
] as const;

export type IrreversibleOp = (typeof IRREVERSIBLE_OPS)[number];

export function isIrreversibleOp(op: string): op is IrreversibleOp {
  return (IRREVERSIBLE_OPS as readonly string[]).includes(op);
}
