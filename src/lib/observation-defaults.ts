/**
 * observation-defaults.ts
 *
 * Persists the last-used observation form values (habitat, weather, license)
 * to `users.last_observation_defaults` (jsonb) so subsequent opens pre-fill
 * the advanced fields, raising Fogg "ability" at zero UX cost.
 *
 * Privacy: this field is read only by the owning user, through
 * getMyProfile() (get_my_profile(): not a public users column). It is never
 * served to third parties.
 *
 * Part of #942 PR3/7 — Observation form redesign.
 */

import { getSupabase, getCachedUser, getCachedSession } from './supabase';
import { getMyProfile, invalidateMyProfile } from './my-profile';

export interface ObservationDefaults {
  habitat?: string;
  weather?: string;
  licenseCode?: string;
}

/**
 * Read the stored defaults for the current user.
 * Returns `{}` when not authenticated or when the column is empty.
 */
export async function getObservationDefaults(): Promise<ObservationDefaults> {
  try {
    const user = await getCachedUser();
    if (!user) return {};

    const me = await getMyProfile();
    if (!me?.last_observation_defaults) return {};

    const raw = me.last_observation_defaults;
    return {
      habitat: typeof raw['habitat'] === 'string' ? raw['habitat'] : undefined,
      weather: typeof raw['weather'] === 'string' ? raw['weather'] : undefined,
      licenseCode: typeof raw['licenseCode'] === 'string' ? raw['licenseCode'] : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * Persist a partial set of defaults after a successful save.
 * Only fields with truthy values are written — undefined/empty values
 * are stripped by `jsonb_strip_nulls` server-side via the merge operator `||`.
 *
 * Call this **after** the observation INSERT commits successfully.
 */
export async function setObservationDefaults(
  partial: Partial<ObservationDefaults>,
): Promise<void> {
  // Early exit: if the caller passes all-undefined fields there is nothing to do.
  // This avoids a getCachedUser() round-trip on every save where advanced fields
  // were left blank. (ArtemIO review suggestion, #942 PR3)
  if (
    partial.habitat === undefined &&
    partial.weather === undefined &&
    partial.licenseCode === undefined
  ) return;

  try {
    // Warm the session first so the Supabase client has the JWT loaded before
    // making the PATCH — avoids 403s on mobile where the client may be freshly
    // initialized (e.g. Astro page navigation) and hasn't rehydrated from storage.
    const session = await getCachedSession();
    if (!session) return;
    const user = session.user;

    // Build a partial object — only persist non-empty values.
    const patch: Record<string, string | null> = {};
    if (partial.habitat !== undefined) patch['habitat'] = partial.habitat || null;
    if (partial.weather !== undefined) patch['weather'] = partial.weather || null;
    if (partial.licenseCode !== undefined) patch['licenseCode'] = partial.licenseCode || null;

    // Nothing to write (all fields were empty strings → all null → patch is empty).
    if (Object.keys(patch).length === 0) return;

    const supabase = getSupabase();

    // Use a raw rpc-free approach: jsonb_strip_nulls is applied by the
    // column default + the merge; we pass the partial and let Postgres
    // merge it with the existing jsonb (|| operator) and strip nulls.
    // Since the Supabase JS client doesn't natively expose jsonb merge,
    // we call a raw SQL statement via rpc or use an update with the
    // full merged object fetched first.
    //
    // For simplicity and safety we do a read-merge-write cycle, which
    // is acceptable given this runs only after a save (not in a hot path).
    const existing = await getMyProfile({ fresh: true });
    // Without the stored defaults the merge would drop them: skip the write.
    if (!existing) return;
    const current = existing.last_observation_defaults ?? {};
    const merged: Record<string, string> = {};

    // Carry forward existing keys.
    for (const [k, v] of Object.entries(current)) {
      if (typeof v === 'string' && v) merged[k] = v;
    }
    // Apply patch (overwrite or delete).
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) {
        delete merged[k];
      } else {
        merged[k] = v;
      }
    }

    const { error } = await supabase
      .from('users')
      .update({ last_observation_defaults: merged })
      .eq('id', user.id);
    // A convenience: the next form simply starts without these defaults.
    if (error) console.warn(`[rastrum] observation defaults not saved (${error.code ?? 'unknown'})`);
    else invalidateMyProfile();
  } catch {
    // Non-fatal — defaults are a convenience feature, not a correctness
    // requirement. Silently swallow errors.
  }
}
