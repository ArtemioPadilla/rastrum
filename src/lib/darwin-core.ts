/**
 * Darwin Core CSV export of a person's own observations — see
 * docs/specs/modules/06-darwin-core.md.
 *
 * Each row is built by the same code as the GBIF archive (occurrenceRow in
 * supabase/functions/export-dwca/archive.ts, re-exported by ./dwca), so the
 * two never disagree on a term, a licence or a name. The difference: this
 * is the observer's own file, so every one of their synced observations is
 * in it, and on request (`exactLocations`) sensitive ones carry the exact
 * point instead of the public one, stated as exact.
 */
import { unparse } from 'papaparse';
import {
  OCCURRENCE_COLUMNS,
  exactCoordinates,
  occurrenceRow,
  rowLicense,
  type OccurrenceColumn,
  type OccurrenceRow,
  type SourceObservation,
} from './dwca';

export type DwCRecord = OccurrenceRow;

export interface DwCInput extends SourceObservation {
  /** The observer's own exact point (get_own_observation_locations), only fetched when asked for. */
  exact?: { lat: number; lng: number } | null;
}

export const DWC_COLUMNS: OccurrenceColumn[] = OCCURRENCE_COLUMNS;

/** The schema default for users.observer_license. */
const DEFAULT_LICENCE = 'CC BY 4.0' as const;

export function toDwCRecord(input: DwCInput, exactLocations = false): DwCRecord {
  // The observer's own file: their own username goes in whatever their
  // profile's privacy (it is their attribution); other people stay as the archive names them.
  const own = input.users ? { ...input.users, profile_public: true, profile_privacy: { profile: 'public' } } : null;
  const row = occurrenceRow({ ...input, users: own }, rowLicense(input.license, input.users?.observer_license, DEFAULT_LICENCE));
  if (exactLocations && (input.obscure_level ?? 'none') !== 'none') {
    const c = exactCoordinates(input.exact ?? null, input.accuracy_m);
    Object.assign(row, c, { geodeticDatum: c.decimalLatitude === '' ? '' : 'EPSG:4326' });
  }
  return row;
}

export function toCSV(rows: DwCRecord[]): string {
  return unparse(rows, { header: true, columns: DWC_COLUMNS as string[] });
}

export function downloadCSV(csv: string, filename: string): void {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// ───────────────────── Institutional export presets ─────────────────────
//
// CONABIO SNIB and CONANP both ingest Darwin Core but use a tighter column
// subset. Both keep the generalization terms, so a file of public points
// still says which ones are generalized.

export const SNIB_COLUMNS: OccurrenceColumn[] = [
  'occurrenceID','eventDate','decimalLatitude','decimalLongitude',
  'coordinateUncertaintyInMeters','scientificName','kingdom',
  'identificationQualifier','identifiedBy','recordedBy','occurrenceStatus',
  'lifeStage',
  'license','rightsHolder','stateProvince','habitat',
  'informationWithheld','dataGeneralizations',
];

export const CONANP_COLUMNS: OccurrenceColumn[] = [
  'occurrenceID','eventDate','decimalLatitude','decimalLongitude',
  'coordinateUncertaintyInMeters','scientificName','kingdom','habitat',
  'informationWithheld','dataGeneralizations',
];

/** SNIB preset: subset columns + ASCII filename. */
export function toCsvSnib(rows: DwCRecord[]): string {
  return unparse(rows, { header: true, columns: SNIB_COLUMNS as string[] });
}

/** CONANP ANP report preset. */
export function toCsvConanp(rows: DwCRecord[]): string {
  return unparse(rows, { header: true, columns: CONANP_COLUMNS as string[] });
}
