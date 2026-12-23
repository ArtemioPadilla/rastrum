/**
 * Domain types — see docs/specs/modules/02-observation.md and
 * docs/specs/modules/04-auth.md.
 *
 * Changes here should be kept in sync with the SQL schema at
 * docs/specs/infra/supabase-schema.sql.
 */

/**
 * Discriminated union for observation ownership. Guest observations live in
 * Dexie only — the sync engine refuses to upload rows whose kind is 'guest'.
 * See docs/specs/modules/04-auth.md § Guest Mode.
 */
export type ObserverRef =
  | { kind: 'user'; id: string /* uuid, FK users.id */ }
  | { kind: 'guest'; localId: string /* local-only, never synced as-is */ };

export type HabitatType =
  | 'forest_pine_oak'
  | 'cloud_forest'
  | 'tropical_dry_forest'
  | 'riparian'
  | 'wetland'
  | 'grassland'
  | 'agricultural'
  | 'urban'
  | 'coastal'
  | 'reef'
  | 'scrubland'
  | 'cave';

export type WeatherTag =
  | 'sunny'
  | 'cloudy'
  | 'overcast'
  | 'light_rain'
  | 'heavy_rain'
  | 'fog'
  | 'storm';

export type EvidenceType =
  | 'direct_sighting' | 'track' | 'scat' | 'burrow' | 'nest'
  | 'feather' | 'bone' | 'sound' | 'camera_trap';

export type IDSource =
  | 'plantnet'
  | 'claude_haiku'
  | 'claude_sonnet'
  | 'onnx_offline'
  | 'human';

export type SyncStatus = 'pending' | 'synced' | 'error' | 'draft';

/** The two public precisions an observer chooses between. */
export type LocationPrecision = 'approx' | 'exact';

export type ObscureLevel = 'none' | '1km' | '0.1deg' | '0.2deg' | '5km' | 'full';

export interface MediaFile {
  id: string;
  mediaType: 'photo' | 'audio' | 'video';
  blob?: Blob; // present in Dexie pre-upload
  url?: string; // R2 URL once uploaded
  mimeType?: string;
  sizeBytes?: number;
}

export interface Observation {
  id: string;
  observerRef: ObserverRef;
  createdAt: string; // ISO 8601 UTC, when it was saved
  /** When it was seen (ISO 8601 UTC): the photo's own date or the person's; unset = createdAt. */
  observedAt?: string | null;
  /** Saved before its photos were read: the sync reads the date (and a draft's place) from the stored photo. */
  observedAtPending?: boolean;
  /** Why a draft has no place: its old photo carries none, so the device's position was not used (photo-date-later.ts). */
  placeMissing?: 'photo_elsewhere';
  /** The place was given by the person on this device (a draft's place step): the photos' own place never replaces it. */
  placeFromPerson?: boolean;

  photos: MediaFile[];
  primaryPhotoIndex: number;

  location: {
    lat: number;
    lng: number;
    accuracyM: number;
    altitudeM: number | null;
    capturedFrom: 'gps' | 'exif' | 'manual';
  };

  identification: {
    scientificName: string;
    commonNameEs: string | null;
    commonNameEn: string | null;
    taxonId: string | null;
    confidence: number;
    source: IDSource;
    status: 'pending' | 'accepted' | 'needs_review';
  };

  habitat: HabitatType | null;
  weather: WeatherTag | null;
  evidenceType: EvidenceType;
  cameraStationId: string | null;
  license: 'CC BY 4.0' | 'CC BY-NC 4.0' | 'CC0' | null;
  contentSensitive: boolean;
  notes: string | null;

  // Env enrichment, filled post-submission (v1.0+)
  moonPhase: string | null;
  moonIllumination: number | null;
  precipitation24hMm: number | null;
  ndviValue: number | null;
  phenologicalSeason: string | null;

  /**
   * M22-range (#742): set when the user confirms a submit-time outlier
   * alert ("yes, this is correct, ~XXX km from the known range"). The
   * obs gets a "Posible extensión de rango" pill on the detail page and
   * lands on the M22 community-validation queue with priority.
   */
  isRangeExtension?: boolean;

  /**
   * #941 — Life stage of the observed individual. Optional.
   * Darwin Core: lifeStage.
   */
  lifeStage?: 'adult' | 'juvenile' | 'subadult' | 'nestling' | 'egg' | 'larva' | 'pupa' | 'unknown' | null;

  /**
   * #941 — Vital status of the observed individual. Optional.
   * Darwin Core: occurrenceStatus extension.
   */
  vitalStatus?: 'alive' | 'dead' | 'injured' | 'unknown' | null;

  /**
   * #1124/#1126 — observer-set "ask for community review" flag. Persists
   * to observations.review_requested and routes into the validate/expert
   * queue (#1126). Does NOT affect consensus weighting.
   */
  reviewRequested?: boolean;
  /**
   * The public precision the observer chose for this observation: approx
   * (about 1 km) or exact. Unset: the observer's profile default applies
   * (the server decides, observation_location_privacy).
   */
  locationPrecision?: LocationPrecision;

  syncStatus: SyncStatus;
  syncedAt: string | null;
  appVersion: string;
  deviceOs: string | null;
}

/** Profile row as stored in public.users. Snake-cased to match Postgres. */
export interface UserProfile {
  id: string;
  username: string | null;
  display_name: string | null;
  bio: string | null;
  avatar_url: string | null;
  preferred_lang: 'es' | 'en' | 'zap' | 'mix' | 'nah' | 'myn' | 'tzo' | 'tze';
  is_expert: boolean;
  expert_taxa: string[] | null;
  observer_license: 'CC BY 4.0' | 'CC BY-NC 4.0' | 'CC0';
  observation_count: number;
  /** @deprecated Use profile_privacy matrix instead (Module 25). Removal planned for v1.2. See docs/runbooks/deprecate-profile-public.md */
  profile_public: boolean;
  /** Module 25 v1.2.0: per-facet privacy matrix. JSONB column. */
  profile_privacy?: Record<string, string> | null;
  /** Module 25 v1.2.0: timestamp recorded when user dismisses the privacy intro banner. */
  dismissed_privacy_intro_at?: string | null;
  gamification_opt_in: boolean;
  streak_digest_opt_in: boolean;
  region_primary: string | null;
  /** Module 28 community discovery: ISO-3166 alpha-2. NULL if undeclared. */
  country_code?: string | null;
  /** Module 28: 'auto' if last set by recompute_user_stats; 'user' once edited via Profile → Edit. */
  country_code_source?: 'auto' | 'user';
  /** Module 28: opt-out of leaderboards + community page. Defaults false. */
  hide_from_leaderboards?: boolean;
  /** PR14: IANA timezone (e.g. 'America/Mexico_City'). NULL = treat as UTC. */
  timezone?: string | null;
  joined_at: string;
  last_observation_at: string | null;
  stats_cached_at: string | null;
  stats_json: UserStats | null;
  created_at: string;
  updated_at: string;
}

/** Stats roll-up stored in public.users.stats_json. Refreshed by Edge Function. */
export interface UserStats {
  total_observations: number;
  research_grade_count: number;
  species_count: number;
  kingdom_breakdown: { Plantae: number; Animalia: number; Fungi: number };
  first_observation_at: string | null;
  last_observation_at: string | null;
  top_families: Array<{ family: string; count: number }>;
  regions: Array<{ state_province: string; count: number }>;
  streak_days: number;
  streak_best: number;
}

/**
 * Row shape returned by the public.validation_queue view.
 * See docs/specs/modules/22-community-validation.md.
 */
export interface ValidationQueueRow {
  observation_id: string;
  observer_id: string;
  observed_at: string;
  state_province: string | null;
  habitat: string | null;
  obscure_level: ObscureLevel;
  primary_id_id: string | null;
  current_taxon_id: string | null;
  current_scientific_name: string | null;
  current_confidence: number | null;
  is_research_grade: boolean | null;
  suggestion_count: number;
  distinct_voter_count: number;
  /** #1126 — observer explicitly asked for community review. */
  review_requested: boolean;
  /** #1126 — kingdom of the current primary ID's taxon (NULL when no ID). Used for expert kingdom pre-routing. */
  current_kingdom: string | null;
  /** #1128 R3 — source of the current primary ID (NULL when no ID). Drives source-trust queue ordering. */
  current_source: string | null;
}

export type UserRole = 'admin' | 'moderator' | 'expert' | 'researcher';
export * from './types.social';
