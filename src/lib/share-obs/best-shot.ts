// M34: "Nominate as best shot" for the owner's main photo. It stores a
// `best_shot` row in `reactions`, a table production does not have yet, so the
// button only appears once a read of that table succeeds: before, a tap showed
// "✓ Nominated" and saved nothing.
import { getSupabase } from '../supabase';
import { photos, type ObservationRow } from './model';
import { el, pageText, show } from './render';

export async function wireBestShot(row: ObservationRow, userId: string): Promise<void> {
  const media = photos(row).find((p) => p.is_primary);
  const btn = el<HTMLButtonElement>('best-shot-btn');
  if (!media || !btn || !row.primary_taxon_id) return;
  const supabase = getSupabase();
  const { text } = pageText();
  const votes = () => supabase.from('reactions').select('id', { count: 'exact' })
    .eq('target_type', 'media').eq('target_id', media.id).eq('reaction_type', 'best_shot');

  const mine = await votes().eq('user_id', userId);
  if (mine.error) return;
  const all = await votes();
  let voted = (mine.data ?? []).length > 0;
  el('best-shot-count')!.textContent = all.count ? text.best_shot_votes.replace('{n}', String(all.count)) : '';
  const paint = () => {
    btn.textContent = voted ? text.best_shot_done : text.best_shot;
    btn.setAttribute('aria-pressed', String(voted));
  };
  paint();
  show('best-shot-mount');

  btn.addEventListener('click', async () => {
    btn.disabled = true;
    const { error } = voted
      ? await supabase.from('reactions').delete().eq('target_type', 'media').eq('target_id', media.id)
        .eq('reaction_type', 'best_shot').eq('user_id', userId)
      : await supabase.from('reactions').insert({
        target_type: 'media', target_id: media.id, reaction_type: 'best_shot', user_id: userId,
      });
    if (!error) voted = !voted;
    paint();
    btn.disabled = false;
  });
}
