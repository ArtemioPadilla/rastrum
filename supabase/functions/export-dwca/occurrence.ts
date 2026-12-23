/**
 * Pure rules for one Darwin Core occurrence row, shared by the archive
 * (./archive.ts, served by export-dwca) and the CSV the export page builds
 * (src/lib/darwin-core.ts). Tested by tests/unit/export-dwca-occurrence.test.ts
 * and src/lib/dwca.test.ts.
 *
 * Coordinates: only the observation's public point (`location_public`) is
 * exported. For an obscured observation that is the centre of a grid
 * cell (public_point() in the schema), so the uncertainty is the cell's
 * half-diagonal plus the GPS accuracy, and the generalization is stated.
 * A `full` observation has no public point and exports no coordinates.
 *
 * People: only usernames, never display names (the site shows a real name
 * to signed-in people only, and a published file is read by anyone), and
 * nobody whose profile is private.
 */
import { readPoint } from '../_shared/geo.ts';

export type ObscureLevel = 'none' | '1km' | '0.1deg' | '0.2deg' | '5km' | 'full';

const METRES_PER_DEG = 111_320;

/** Grid cell in degrees per level; mirrors public.obscure_cell_deg(). */
export const CELL_DEG: Record<Exclude<ObscureLevel, 'none' | 'full'>, number> = {
  '1km': 1 / 111,
  '0.1deg': 0.1,
  '0.2deg': 0.2,
  '5km': 5 / 111,
};

const GENERALIZATION: Record<Exclude<ObscureLevel, 'none'>, string> = {
  '1km': 'Coordinates generalized to the centre of a 1 km grid cell',
  '0.1deg': 'Coordinates generalized to the centre of a 0.1 degree grid cell',
  '0.2deg': 'Coordinates generalized to the centre of a 0.2 degree grid cell',
  '5km': 'Coordinates generalized to the centre of a 5 km grid cell',
  full: 'Coordinates not published',
};

export interface PublicCoordinates {
  decimalLatitude: number | '';
  decimalLongitude: number | '';
  coordinateUncertaintyInMeters: number | '';
  dataGeneralizations: string;
  informationWithheld: string;
}

function gpsAccuracy(accuracyM: number | null | undefined): number | null {
  return accuracyM != null && Number.isFinite(accuracyM) && accuracyM >= 0 ? accuracyM : null;
}

export function publicCoordinates(
  locationPublic: unknown,
  level: ObscureLevel | null,
  accuracyM: number | null,
): PublicCoordinates {
  const lvl: ObscureLevel = level ?? 'none';
  const pt = lvl === 'full' ? null : readPoint(locationPublic);
  const accuracy = gpsAccuracy(accuracyM);

  if (lvl === 'none') {
    return {
      decimalLatitude: pt ? pt.lat : '',
      decimalLongitude: pt ? pt.lng : '',
      coordinateUncertaintyInMeters: pt && accuracy != null ? Math.round(accuracy) : '',
      dataGeneralizations: '',
      informationWithheld: '',
    };
  }
  if (!pt) {
    return {
      decimalLatitude: '',
      decimalLongitude: '',
      coordinateUncertaintyInMeters: '',
      dataGeneralizations: GENERALIZATION.full,
      informationWithheld: 'Location withheld (sensitive species or observer request)',
    };
  }
  const cell = CELL_DEG[lvl as keyof typeof CELL_DEG];
  const halfDiagonal = (cell * METRES_PER_DEG * Math.SQRT2) / 2;
  return {
    decimalLatitude: pt.lat,
    decimalLongitude: pt.lng,
    coordinateUncertaintyInMeters: Math.ceil(halfDiagonal + (accuracy ?? 0)),
    dataGeneralizations: GENERALIZATION[lvl as keyof typeof GENERALIZATION],
    informationWithheld: 'Precise location withheld (sensitive species or observer request)',
  };
}

/** The observer's own exact point, stated as exact: for a file they keep. */
export function exactCoordinates(
  point: { lat: number; lng: number } | null,
  accuracyM: number | null,
): PublicCoordinates {
  const accuracy = gpsAccuracy(accuracyM);
  return {
    decimalLatitude: point ? point.lat : '',
    decimalLongitude: point ? point.lng : '',
    coordinateUncertaintyInMeters: point && accuracy != null ? Math.round(accuracy) : '',
    dataGeneralizations: '',
    informationWithheld: '',
  };
}

// ─────────────────────────── licences ───────────────────────────
//
// GBIF accepts CC0 1.0, CC BY 4.0 and CC BY-NC 4.0, one per dataset, and
// asks for the licence URI in the record-level field. The URIs and EML
// wording are the IPT manual's ("Applying a license").

export type LicenceCode = 'CC0' | 'CC BY 4.0' | 'CC BY-NC 4.0';

interface LicenceInfo {
  uri: string;
  title: string;
  /** Strictness: a dataset's licence must be at least as strict as every record's. */
  rank: number;
}

export const LICENCES: Record<LicenceCode, LicenceInfo> = {
  'CC0':          { uri: 'http://creativecommons.org/publicdomain/zero/1.0/legalcode', title: 'Public Domain (CC0 1.0)', rank: 0 },
  'CC BY 4.0':    { uri: 'http://creativecommons.org/licenses/by/4.0/legalcode', title: 'Creative Commons Attribution (CC-BY) 4.0 License', rank: 1 },
  'CC BY-NC 4.0': { uri: 'http://creativecommons.org/licenses/by-nc/4.0/legalcode', title: 'Creative Commons Attribution Non Commercial (CC-BY-NC) 4.0 License', rank: 2 },
};

/** The licence a value names (stored label, SPDX id or Creative Commons URL), or null. */
export function licenceCode(value: string | null | undefined): LicenceCode | null {
  if (!value) return null;
  const v = value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/(legalcode)?$/, '');
  if (['cc0', 'cc0-1.0', 'cc0 1.0', 'creativecommons.org/publicdomain/zero/1.0'].includes(v)) return 'CC0';
  if (['cc by 4.0', 'cc-by-4.0', 'creativecommons.org/licenses/by/4.0'].includes(v)) return 'CC BY 4.0';
  if (['cc by-nc 4.0', 'cc-by-nc-4.0', 'creativecommons.org/licenses/by-nc/4.0'].includes(v)) return 'CC BY-NC 4.0';
  return null;
}

/** The observation's own licence, else its observer's default, else the dataset's. */
export function rowLicense(
  observationLicense: string | null | undefined,
  observerLicense: string | null | undefined,
  datasetLicense: LicenceCode,
): LicenceCode {
  return licenceCode(observationLicense) ?? licenceCode(observerLicense) ?? datasetLicense;
}

export function licenseUrl(code: LicenceCode): string {
  return LICENCES[code].uri;
}

/** The strictest of the licences given (CC0 when none). */
export function strictestLicence(codes: Iterable<LicenceCode>): LicenceCode {
  let best: LicenceCode = 'CC0';
  for (const c of codes) if (LICENCES[c].rank > LICENCES[best].rank) best = c;
  return best;
}

// ─────────────────────────── people ─────────────────────────────

export interface PersonRef {
  username?: string | null;
  profile_public?: boolean | null;
  profile_privacy?: Record<string, unknown> | null;
}

/** A profile only its owner can see. */
export function isPrivateProfile(u: PersonRef | null | undefined): boolean {
  return !u || u.profile_public === false || u.profile_privacy?.profile === 'private';
}

/**
 * A person's handle, only if their profile is open to anyone: the published
 * file is read by people who are not signed in, so a profile shown only to
 * signed-in people (or with no `profile` facet, which can_see_facet reads
 * as signed-in only) is not named.
 */
export function handle(u: PersonRef | null | undefined): string {
  return u && !isPrivateProfile(u) && u.profile_privacy?.profile === 'public' && u.username ? u.username : '';
}

const MACHINE_IDENTIFIER: Record<string, string> = {
  plantnet: 'Pl@ntNet (automated identification)',
  claude_haiku: 'Claude Haiku (automated identification)',
  claude_sonnet: 'Claude Sonnet (automated identification)',
  bedrock: 'Claude on AWS Bedrock (automated identification)',
  openai: 'OpenAI vision model (automated identification)',
  azure_openai: 'Azure OpenAI vision model (automated identification)',
  gemini: 'Gemini (automated identification)',
  vertex_ai: 'Gemini on Vertex AI (automated identification)',
  onnx_offline: 'On-device model (automated identification)',
  onnx_efficientnet_lite0: 'EfficientNet-Lite0 on-device (automated identification)',
  birdnet_lite: 'BirdNET Lite (automated identification)',
  camera_trap_megadetector: 'MegaDetector (automated identification)',
  phi_vision: 'Phi-3.5 Vision on-device (automated identification)',
  webllm_phi35_vision: 'Phi-3.5 Vision on-device (automated identification)',
  onnx_gemma4_vision: 'Gemma on-device (automated identification)',
  speciesnet_distilled: 'SpeciesNet on-device (automated identification)',
};

/**
 * dwc:identifiedBy. A model names itself; a person's identification names
 * the person who validated it, else the observer, by username only.
 */
export function identifiedBy(
  source: string | null | undefined,
  validator: PersonRef | null | undefined,
  observer: PersonRef | null | undefined,
): string {
  if (source && source !== 'human') return MACHINE_IDENTIFIER[source] ?? 'Automated identification';
  if (source !== 'human') return '';
  return validator ? handle(validator) : handle(observer);
}

// ─────────────────────────── vocabulary ─────────────────────────

const MAJOR_RANKS = new Set(['kingdom', 'phylum', 'class', 'order', 'family', 'genus', 'species']);

/** dwc:taxonRank: the rank of the supplied name, if it is a major Linnean rank. */
export function taxonRankTerm(rank: string | null | undefined): string {
  const r = rank?.trim().toLowerCase() ?? '';
  return MAJOR_RANKS.has(r) ? r : '';
}

/** dwc:vitality from observations.vital_status (an injured organism is alive). */
export function vitality(status: string | null | undefined): string {
  if (status === 'alive' || status === 'injured') return 'alive';
  if (status === 'dead') return 'dead';
  return '';
}

/** dwc:lifeStage from observations.life_stage. */
export function lifeStage(stage: string | null | undefined): string {
  return stage && stage !== 'unknown' ? stage : '';
}

/** dwc:degreeOfEstablishment from observations.establishment_means ('wild' says nothing about it). */
export function degreeOfEstablishment(means: string | null | undefined): string {
  return means === 'cultivated' || means === 'captive' ? means : '';
}

/**
 * dcterms:references: the observation's page. occurrenceID stays the bare
 * uuid (see docs/gbif-ipt.md, "occurrenceID"); this is how a reader finds it.
 */
export function occurrenceReference(id: string): string {
  return `https://rastrum.org/share/obs/?id=${encodeURIComponent(id)}`;
}
