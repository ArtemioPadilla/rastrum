// The one read behind /share/obs/. Everything the page shows comes back in a
// single request, so it can start from an inline script in <head>, before any
// bundle has loaded. No imports: the page frontmatter uses it at build time.

/** localStorage/`window` name of the request started in <head>. */
export const EARLY_KEY = '__rastrumShareObs';

const COLUMNS = [
  'id', 'observed_at', 'obscure_level', 'state_province', 'habitat', 'weather', 'establishment_means',
  'observer_id', 'last_material_edit_at', 'is_range_extension', 'location_public', 'evidence_type',
  'content_sensitive', 'vital_status', 'primary_taxon_id',
  'places:place_id(slug,name,place_type)',
  'taxa:primary_taxon_id(slug,scientific_name,common_name_es,common_name_en)',
  'media_files(id,url,thumbnail_url,is_primary,sort_order,deleted_at,media_type,mime_type)',
];

const IDENTIFICATION = 'id,scientific_name,is_primary,is_research_grade,confidence,source,validated_by,created_at';

/** Usernames only: names follow each person's setting, so page.ts asks
 *  member_names() for them. People who signed in also get `notes`, which the
 *  owner's manage panel edits. */
export function observationSelect(signedIn: boolean): string {
  return signedIn
    ? [...COLUMNS, 'notes',
      'users:observer_id(username,profile_public)',
      `identifications(${IDENTIFICATION},validator:validated_by(username,profile_public))`].join(',')
    : [...COLUMNS,
      'users:observer_id(username,profile_public)',
      `identifications(${IDENTIFICATION},validator:validated_by(username,profile_public))`].join(',');
}

/** REST URL without the id filter; append the id. */
export function observationRestUrl(supabaseUrl: string, signedIn: boolean): string {
  const params = new URLSearchParams({
    select: observationSelect(signedIn),
    'media_files.deleted_at': 'is.null',
    'media_files.order': 'is_primary.desc.nullslast,sort_order.asc',
  });
  return `${supabaseUrl}/rest/v1/observations?${params}&id=eq.`;
}
