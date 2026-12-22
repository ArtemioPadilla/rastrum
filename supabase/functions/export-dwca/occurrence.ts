/**
 * Pure rules for one Darwin Core occurrence row, kept apart from the HTTP
 * handler so they can be tested (tests/unit/export-dwca-occurrence.test.ts).
 *
 * Coordinates: only the observation's public point (`location_public`) is
 * ever exported. For an obscured observation that is the centre of a grid
 * cell (public_point() in the schema), so the uncertainty is the cell's
 * half-diagonal plus the GPS accuracy, and the generalization is stated.
 * A `full` observation has no public point and exports no coordinates.
 */
import { readPoint } from '../_shared/geo.ts';

export type ObscureLevel = 'none' | '0.1deg' | '0.2deg' | '5km' | 'full';

const METRES_PER_DEG = 111_320;

/** Grid cell in degrees per level; mirrors public.obscure_cell_deg(). */
export const CELL_DEG: Record<Exclude<ObscureLevel, 'none' | 'full'>, number> = {
  '0.1deg': 0.1,
  '0.2deg': 0.2,
  '5km': 5 / 111,
};

const GENERALIZATION: Record<Exclude<ObscureLevel, 'none'>, string> = {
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

export function publicCoordinates(
  locationPublic: unknown,
  level: ObscureLevel | null,
  accuracyM: number | null,
): PublicCoordinates {
  const lvl: ObscureLevel = level ?? 'none';
  const pt = lvl === 'full' ? null : readPoint(locationPublic);
  const accuracy = accuracyM != null && Number.isFinite(accuracyM) && accuracyM >= 0 ? accuracyM : null;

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

/** The observation's own license, else its observer's default, else the dataset's. */
export function rowLicense(
  observationLicense: string | null | undefined,
  observerLicense: string | null | undefined,
  datasetLicense: string,
): string {
  return observationLicense || observerLicense || datasetLicense;
}

export function licenseUrl(license: string): string {
  switch (license) {
    case 'CC0-1.0': case 'CC0':               return 'https://creativecommons.org/publicdomain/zero/1.0/';
    case 'CC-BY-4.0': case 'CC BY 4.0':       return 'https://creativecommons.org/licenses/by/4.0/';
    case 'CC-BY-NC-4.0': case 'CC BY-NC 4.0': return 'https://creativecommons.org/licenses/by-nc/4.0/';
    default: return license;
  }
}
