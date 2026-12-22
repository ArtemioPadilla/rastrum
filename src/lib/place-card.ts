/** The social line of an Explore → Places card (#711, ExplorePlacesView.astro). */

export function placeSocialLayer(
  place: { observer_count?: number; last_obs_at?: string | null },
  lang: string,
): { observersStr: string; lastActivityStr: string } {
  const observers = place.observer_count ?? 0;
  const observersStr = observers > 0 ? `👥 ${observers.toLocaleString()}` : '';
  const lastActivityStr = place.last_obs_at
    ? `🕒 ${new Date(place.last_obs_at).toLocaleDateString(lang === 'es' ? 'es-MX' : 'en-US', { year: 'numeric', month: 'short' })}`
    : '';
  return { observersStr, lastActivityStr };
}
