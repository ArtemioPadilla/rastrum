/**
 * Notification settings save only what the user changed, on top of the
 * preferences as they are now in the database: another tab, or the email
 * unsubscribe link (digest_unsubscribe), may have changed other keys since
 * the page loaded, and writing the page's stale copy back would undo that.
 */
export type PrefChange = { path: [string] | [string, string]; value: unknown };

export function applyPrefChanges(current: unknown, changes: Iterable<PrefChange>): Record<string, unknown> {
  const out: Record<string, unknown> =
    current && typeof current === 'object' && !Array.isArray(current) ? structuredClone(current as Record<string, unknown>) : {};
  for (const { path, value } of changes) {
    if (path.length === 1) {
      out[path[0]] = value;
      continue;
    }
    const [group, key] = path;
    const existing = out[group];
    const obj = existing && typeof existing === 'object' && !Array.isArray(existing) ? (existing as Record<string, unknown>) : {};
    obj[key] = value;
    out[group] = obj;
  }
  return out;
}
