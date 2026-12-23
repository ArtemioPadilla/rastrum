/**
 * Whether the card carries the "Sensitive species / Location coarsened"
 * badge: for a coarser level than the default. Every observation is shown
 * at about 1 km by default, so 1km says nothing about the species.
 */
export function showsCoarsenedBadge(level: string | null | undefined): boolean {
  return !!level && level !== 'none' && level !== '1km';
}
