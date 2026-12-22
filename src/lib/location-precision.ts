/**
 * The public precision of an observation's location: approx (the point
 * others see is snapped to a ~1 km grid) or exact. New observations take
 * the observer's profile default unless they choose otherwise; protected
 * species are hidden more whatever is chosen (server side).
 */
import type { LocationPrecision } from './types';

export const DEFAULT_PRECISION: LocationPrecision = 'approx';

export function asPrecision(value: unknown): LocationPrecision {
  return value === 'exact' ? 'exact' : DEFAULT_PRECISION;
}

/**
 * The signed-in observer's saved default (approx when they never chose);
 * null when signed out or it could not be read.
 */
export async function readMyLocationDefault(): Promise<LocationPrecision | null> {
  try {
    const { getSupabase, getCachedUser } = await import('./supabase');
    const user = await getCachedUser();
    if (!user) return null;
    const { data, error } = await getSupabase()
      .from('user_location_prefs')
      .select('location_precision')
      .eq('user_id', user.id)
      .maybeSingle<{ location_precision: string }>();
    return error ? null : asPrecision(data?.location_precision);
  } catch {
    return null;
  }
}

/** Saves the signed-in observer's default; throws on failure. */
export async function saveMyLocationDefault(value: LocationPrecision): Promise<void> {
  const { getSupabase, getCachedUser } = await import('./supabase');
  const user = await getCachedUser();
  if (!user) throw new Error('not signed in');
  const { error } = await getSupabase()
    .from('user_location_prefs')
    .upsert({ user_id: user.id, location_precision: value, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
  if (error) throw error;
}


/**
 * The choice in a LocationPrecisionField: what the person picked, or the
 * saved default the field was set to. Undefined when neither happened (not
 * signed in, the default not read yet or unreadable) or the field is not on
 * the page: the server then applies the observer's profile default, rather
 * than the field's placeholder overriding it.
 */
export function readPrecision(fieldId: string): LocationPrecision | undefined {
  const field = document.getElementById(fieldId);
  if (!field || !(field.dataset.touched || field.dataset.default)) return undefined;
  const checked = field.querySelector<HTMLInputElement>('input[type="radio"]:checked');
  return checked ? asPrecision(checked.value) : undefined;
}

/** Sets a LocationPrecisionField to a value. */
export function setPrecision(fieldId: string, value: LocationPrecision): void {
  for (const input of document.querySelectorAll<HTMLInputElement>(`#${fieldId} input[type="radio"]`)) {
    input.checked = input.value === value;
  }
}
