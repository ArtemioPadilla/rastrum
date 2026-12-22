// M34: "Nominate as best shot" for the owner's main photo, stored as a
// `best_shot` photo reaction through the react Edge Function (rate-limited
// like every reaction). The button only appears once a read succeeds, so a
// failed read never shows a nomination that wasn't saved.
import { getSupabase } from '../supabase';
import { react } from '../social';
import { photos, type ObservationRow } from './model';
import { el, pageText, show } from './render';

export async function wireBestShot(row: ObservationRow, userId: string): Promise<void> {
  const media = photos(row).find((p) => p.is_primary);
  const btn = el<HTMLButtonElement>('best-shot-btn');
  if (!media || !btn || !row.primary_taxon_id) return;
  const supabase = getSupabase();
  const { text } = pageText();
  const votes = () => supabase.from('photo_reactions').select('id', { count: 'exact' })
    .eq('media_file_id', media.id).eq('kind', 'best_shot');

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
    try {
      const { action } = await react({ target: 'photo', target_id: media.id, kind: 'best_shot' });
      voted = action === 'inserted';
    } catch { /* unchanged; the button shows the saved state */ }
    paint();
    btn.disabled = false;
  });
}
