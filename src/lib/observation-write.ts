import type { SupabaseClient } from '@supabase/supabase-js';

const UNIQUE_VIOLATION = '23505';

export type ObservationRow = { id: string } & Record<string, unknown>;

/**
 * Saves the signed-in user's own observation: insert, or update by id when a
 * previous attempt already created the row.
 *
 * Never `upsert`: `INSERT … ON CONFLICT DO UPDATE` reads the proposed values
 * back, so Postgres demands SELECT on every column written, and clients have
 * no SELECT on the precise `location` (#1219). An upsert is refused with
 * 42501 for every user.
 */
export async function saveOwnObservation(
  supabase: SupabaseClient,
  row: ObservationRow,
): Promise<void> {
  const inserted = await supabase.from('observations').insert(row);
  if (!inserted.error) return;
  if (inserted.error.code !== UNIQUE_VIOLATION) throw writeError('insert', inserted.error);

  const { id, ...changes } = row;
  const updated = await supabase.from('observations').update(changes).eq('id', id).select('id');
  if (updated.error) throw writeError('update', updated.error);
  // RLS filters a row the caller may not write instead of raising, so an
  // empty result would otherwise look like a successful sync.
  if ((updated.data ?? []).length !== 1) {
    throw new Error('observation update matched no row the user may write');
  }
}

/** PostgREST errors are plain objects: String(err) would store "[object Object]". */
function writeError(step: 'insert' | 'update', e: { code?: string; message: string }): Error {
  return new Error(`observation ${step} failed (${e.code ?? 'no code'}): ${e.message}`);
}
