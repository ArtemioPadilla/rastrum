/** Cards of the home page's "Near you" strip (HomeNearby.astro). */

export type Lang = 'en' | 'es';

export interface NearbyRow {
  id: string;
  scientific_name: string | null;
  common_name_en: string | null;
  common_name_es: string | null;
  photo_url: string | null;
  observed_at: string;
  distance_m: number;
}

function escape(s: string): string {
  const m: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return s.replace(/[&<>"']/g, (c) => m[c]);
}

export function nearbyDisplayName(row: NearbyRow, lang: Lang): string {
  return (lang === 'es'
    ? row.common_name_es ?? row.common_name_en
    : row.common_name_en ?? row.common_name_es) ?? row.scientific_name ?? '';
}

/**
 * One card. `blur` is the sensitive-photo cover for this row when it has
 * one (sensitive-media-client), which replaces the plain image.
 */
export function renderNearbyCard(
  row: NearbyRow,
  lang: Lang,
  shareBase: string,
  labelKmAway: string,
  blur: { slot: string; overlay: string } | null = null,
): string {
  const displayName = nearbyDisplayName(row, lang);
  const distKm = row.distance_m > 0 ? (row.distance_m / 1000).toFixed(1) : null;
  const distLabel = distKm ? labelKmAway.replace('{{dist}}', distKm) : '';
  const imgHtml = blur
    ? blur.slot
    : row.photo_url
    ? `<img src="${escape(row.photo_url)}" alt="${escape(displayName)}" loading="lazy" class="w-full h-full object-cover" />`
    : '';
  const href = `${shareBase}?id=${escape(row.id)}`;
  return `<li class="relative">
      <a href="${href}" class="block overflow-hidden rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/50 hover:border-emerald-400 dark:hover:border-emerald-600 transition-colors">
        <div class="aspect-square w-full bg-zinc-100 dark:bg-zinc-800 overflow-hidden">
          ${imgHtml}
        </div>
        <div class="p-2">
          <p class="text-xs italic font-semibold text-zinc-900 dark:text-zinc-100 truncate">${escape(displayName)}</p>
          ${distLabel ? `<p class="text-[11px] text-emerald-700 dark:text-emerald-400 mt-0.5">${escape(distLabel)}</p>` : ''}
        </div>
      </a>
      ${blur ? blur.overlay : ''}
    </li>`;
}
