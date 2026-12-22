/**
 * The Darwin Core Archive, as files: meta.xml, eml.xml, occurrence.txt and
 * (optionally) multimedia.txt. Pure, so the Edge Function (./index.ts, which
 * zips it) and Vitest (src/lib/dwca.ts re-exports it) run the same code.
 *
 * What goes in is what the site shows the public (isPublishable); each
 * record carries its own licence and the dataset licence is the strictest
 * of them. Requirements and their sources: docs/gbif-ipt.md.
 */
import { readPoint } from '../_shared/geo.ts';
import {
  type LicenceCode,
  type ObscureLevel,
  type PersonRef,
  LICENCES,
  degreeOfEstablishment,
  handle,
  identifiedBy,
  isPrivateProfile,
  licenseUrl,
  lifeStage,
  occurrenceReference,
  publicCoordinates,
  rowLicense,
  strictestLicence,
  taxonRankTerm,
  vitality,
} from './occurrence.ts';
import { DATASET, type Agent, type DatasetFacts } from './dataset.ts';

// ─────────────────────────── source rows ────────────────────────

export interface SourceIdentification {
  scientific_name: string | null;
  confidence: number | null;
  source: string | null;
  is_primary: boolean;
  is_research_grade?: boolean | null;
  validator?: PersonRef | null;
}

/** One observations row as export-dwca selects it. */
export interface SourceObservation {
  id: string;
  observed_at: string;
  accuracy_m: number | null;
  obscure_level: ObscureLevel | null;
  location_public: unknown;
  sync_status?: string | null;
  hidden?: boolean | null;
  state_province: string | null;
  country_code?: string | null;
  habitat: string | null;
  establishment_means?: string | null;
  vital_status?: string | null;
  life_stage?: string | null;
  license: string | null;
  observer_id: string;
  taxa: { kingdom: string | null; scientific_name: string | null; taxon_rank?: string | null } | null;
  identifications: SourceIdentification[];
  users: (PersonRef & { observer_license?: string | null }) | null;
}

export interface SourceMedia {
  observation_id: string;
  url: string;
  mime_type: string | null;
  media_type: 'photo' | 'audio' | 'video';
  created_at: string;
}

/**
 * Whether the public can see this observation on the site: synced, not
 * hidden by moderation, from a profile that is not private, and (when its
 * location is obscured) already given its public point. A `full`
 * observation is never shown to the public (obs_public_read needs a
 * location_obscured, which `full` never gets).
 */
export function isPublishable(o: SourceObservation): boolean {
  if (o.sync_status != null && o.sync_status !== 'synced') return false;
  if (o.hidden === true) return false;
  if (isPrivateProfile(o.users)) return false;
  const level = o.obscure_level ?? 'none';
  if (level === 'full') return false;
  if (level !== 'none' && !readPoint(o.location_public)) return false;
  return true;
}

// ─────────────────────────── occurrence.txt ─────────────────────

const DWC = 'http://rs.tdwg.org/dwc/terms/';
const DC = 'http://purl.org/dc/terms/';

export const OCCURRENCE_TERMS = {
  occurrenceID: DWC + 'occurrenceID',
  basisOfRecord: DWC + 'basisOfRecord',
  eventDate: DWC + 'eventDate',
  decimalLatitude: DWC + 'decimalLatitude',
  decimalLongitude: DWC + 'decimalLongitude',
  geodeticDatum: DWC + 'geodeticDatum',
  coordinateUncertaintyInMeters: DWC + 'coordinateUncertaintyInMeters',
  countryCode: DWC + 'countryCode',
  stateProvince: DWC + 'stateProvince',
  scientificName: DWC + 'scientificName',
  taxonRank: DWC + 'taxonRank',
  kingdom: DWC + 'kingdom',
  identificationQualifier: DWC + 'identificationQualifier',
  identifiedBy: DWC + 'identifiedBy',
  recordedBy: DWC + 'recordedBy',
  occurrenceStatus: DWC + 'occurrenceStatus',
  vitality: DWC + 'vitality',
  lifeStage: DWC + 'lifeStage',
  degreeOfEstablishment: DWC + 'degreeOfEstablishment',
  habitat: DWC + 'habitat',
  license: DC + 'license',
  rightsHolder: DC + 'rightsHolder',
  references: DC + 'references',
  informationWithheld: DWC + 'informationWithheld',
  dataGeneralizations: DWC + 'dataGeneralizations',
} as const;

export type OccurrenceColumn = keyof typeof OCCURRENCE_TERMS;
/** Column order of occurrence.txt; index 0 is the core id (occurrenceID). */
export const OCCURRENCE_COLUMNS = Object.keys(OCCURRENCE_TERMS) as OccurrenceColumn[];
export type OccurrenceRow = Record<OccurrenceColumn, string | number>;

export const MULTIMEDIA_TERMS = {
  identifier: DC + 'identifier',
  type: DC + 'type',
  format: DC + 'format',
  license: DC + 'license',
  rightsHolder: DC + 'rightsHolder',
  created: DC + 'created',
} as const;
export type MultimediaColumn = 'coreId' | keyof typeof MULTIMEDIA_TERMS;
export const MULTIMEDIA_COLUMNS: MultimediaColumn[] = ['coreId', ...Object.keys(MULTIMEDIA_TERMS) as (keyof typeof MULTIMEDIA_TERMS)[]];
export type MultimediaRow = Record<MultimediaColumn, string>;

function primaryId(o: SourceObservation): SourceIdentification | undefined {
  return o.identifications.find((i) => i.is_primary) ?? o.identifications[0];
}

export function occurrenceRow(o: SourceObservation, recordLicence: LicenceCode): OccurrenceRow {
  const coords = publicCoordinates(o.location_public, o.obscure_level, o.accuracy_m);
  const id0 = primaryId(o);
  const name = id0?.scientific_name || o.taxa?.scientific_name || '';
  // taxa.taxon_rank describes the taxon's name; only use it when that is the name published.
  const rank = o.taxa?.scientific_name && name === o.taxa.scientific_name ? taxonRankTerm(o.taxa.taxon_rank) : '';
  const observer = handle(o.users);
  return {
    occurrenceID: o.id,
    basisOfRecord: 'HumanObservation',
    eventDate: o.observed_at,
    decimalLatitude: coords.decimalLatitude,
    decimalLongitude: coords.decimalLongitude,
    geodeticDatum: coords.decimalLatitude === '' ? '' : 'EPSG:4326',
    coordinateUncertaintyInMeters: coords.coordinateUncertaintyInMeters,
    // country_code is derived from the precise point: near a border it would say more than the public cell.
    countryCode: (o.obscure_level ?? 'none') === 'none' && /^[A-Z]{2}$/.test(o.country_code ?? '') ? o.country_code! : '',
    stateProvince: o.state_province ?? '',
    scientificName: name,
    taxonRank: rank,
    kingdom: o.taxa?.kingdom ?? '',
    identificationQualifier: id0?.confidence != null && id0.confidence < 0.7 ? 'cf.' : '',
    identifiedBy: identifiedBy(id0?.source, id0?.validator, o.users),
    recordedBy: observer,
    occurrenceStatus: 'present',
    vitality: vitality(o.vital_status),
    lifeStage: lifeStage(o.life_stage),
    degreeOfEstablishment: degreeOfEstablishment(o.establishment_means),
    habitat: o.habitat?.replace(/_/g, ' ') ?? '',
    license: licenseUrl(recordLicence),
    rightsHolder: observer,
    references: occurrenceReference(o.id),
    informationWithheld: coords.informationWithheld,
    dataGeneralizations: coords.dataGeneralizations,
  };
}

function tsvCell(v: unknown): string {
  if (v == null) return '';
  // Tabs and line breaks would split a field: meta.xml declares no quoting.
  return String(v).replace(/[\t\n\r]/g, ' ');
}

export function buildTsv<C extends string>(columns: readonly C[], rows: Record<C, unknown>[]): string {
  const lines = rows.map((r) => columns.map((c) => tsvCell(r[c])).join('\t'));
  return [columns.join('\t'), ...lines].join('\n') + '\n';
}

// ─────────────────────────── meta.xml ───────────────────────────

export function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export function buildMetaXml(includeMultimedia: boolean): string {
  const occFields = OCCURRENCE_COLUMNS.map((c, i) =>
    i === 0 ? `    <id index="0"/>\n    <field index="0" term="${OCCURRENCE_TERMS[c]}"/>`
      : `    <field index="${i}" term="${OCCURRENCE_TERMS[c]}"/>`).join('\n');
  const mmFields = MULTIMEDIA_COLUMNS.slice(1).map((c, i) =>
    `    <field index="${i + 1}" term="${MULTIMEDIA_TERMS[c as keyof typeof MULTIMEDIA_TERMS]}"/>`).join('\n');
  const multimedia = includeMultimedia ? `
  <extension encoding="UTF-8" fieldsTerminatedBy="\\t" linesTerminatedBy="\\n"
             fieldsEnclosedBy="" ignoreHeaderLines="1"
             rowType="http://rs.gbif.org/terms/1.0/Multimedia">
    <files><location>multimedia.txt</location></files>
    <coreid index="0"/>
${mmFields}
  </extension>` : '';
  return `<?xml version="1.0" encoding="utf-8"?>
<archive xmlns="http://rs.tdwg.org/dwc/text/" metadata="eml.xml">
  <core encoding="UTF-8" fieldsTerminatedBy="\\t" linesTerminatedBy="\\n"
        fieldsEnclosedBy="" ignoreHeaderLines="1"
        rowType="http://rs.tdwg.org/dwc/terms/Occurrence">
    <files><location>occurrence.txt</location></files>
${occFields}
  </core>${multimedia}
</archive>
`;
}

// ─────────────────────────── eml.xml ────────────────────────────
//
// GBIF Metadata Profile 1.2 (EML 2.1.1). Elements of <dataset> are a
// sequence in the profile's schema, so their order below is part of the
// contract: title, creator, metadataProvider, pubDate, language, abstract,
// keywordSet, intellectualRights, coverage, contact, methods.

export const EML_NAMESPACE = 'eml://ecoinformatics.org/eml-2.1.1';
export const EML_SCHEMA = 'http://rs.gbif.org/schema/eml-gbif-profile/1.2/eml.xsd';

export interface Coverage {
  bbox?: [number, number, number, number];
  start?: string;
  end?: string;
  kingdoms: string[];
}

function agentXml(tag: string, a: Agent): string {
  const lines = [`      <organizationName>${escapeXml(a.organizationName)}</organizationName>`];
  if (a.positionName) lines.push(`      <positionName>${escapeXml(a.positionName)}</positionName>`);
  if (a.email) lines.push(`      <electronicMailAddress>${escapeXml(a.email)}</electronicMailAddress>`);
  if (a.onlineUrl) lines.push(`      <onlineUrl>${escapeXml(a.onlineUrl)}</onlineUrl>`);
  return `    <${tag}>\n${lines.join('\n')}\n    </${tag}>`;
}

export function intellectualRightsXml(code: LicenceCode): string {
  const l = LICENCES[code];
  const link = `<ulink url="${l.uri}"><citetitle>${escapeXml(l.title)}</citetitle></ulink>`;
  const para = code === 'CC0'
    ? `To the extent possible under law, the publisher has waived all rights to these data and has dedicated them to the ${link}. Users may copy, modify, distribute and use the work, including for commercial purposes, without restriction`
    : `This work is licensed under a ${link}.`;
  return `    <intellectualRights>\n      <para>${para}</para>\n    </intellectualRights>`;
}

function coverageXml(c: Coverage): string {
  const parts: string[] = [];
  if (c.bbox) {
    const [w, s, e, n] = c.bbox.map((v) => Number(v.toFixed(6)));
    parts.push(`      <geographicCoverage>
        <geographicDescription>Area covered by the published points of the records</geographicDescription>
        <boundingCoordinates>
          <westBoundingCoordinate>${w}</westBoundingCoordinate>
          <eastBoundingCoordinate>${e}</eastBoundingCoordinate>
          <northBoundingCoordinate>${n}</northBoundingCoordinate>
          <southBoundingCoordinate>${s}</southBoundingCoordinate>
        </boundingCoordinates>
      </geographicCoverage>`);
  }
  if (c.start && c.end) {
    parts.push(`      <temporalCoverage>
        <rangeOfDates>
          <beginDate><calendarDate>${escapeXml(c.start.slice(0, 10))}</calendarDate></beginDate>
          <endDate><calendarDate>${escapeXml(c.end.slice(0, 10))}</calendarDate></endDate>
        </rangeOfDates>
      </temporalCoverage>`);
  }
  if (c.kingdoms.length > 0) {
    const cls = c.kingdoms.map((k) => `        <taxonomicClassification>
          <taxonRankName>kingdom</taxonRankName>
          <taxonRankValue>${escapeXml(k)}</taxonRankValue>
        </taxonomicClassification>`).join('\n');
    parts.push(`      <taxonomicCoverage>\n${cls}\n      </taxonomicCoverage>`);
  }
  return parts.length ? `    <coverage>\n${parts.join('\n')}\n    </coverage>` : '';
}

export interface EmlOptions {
  packageId: string;
  pubDate: string;
  licence: LicenceCode;
  coverage: Coverage;
  facts?: DatasetFacts;
}

export function buildEmlXml(opts: EmlOptions): string {
  const f = opts.facts ?? DATASET;
  const coverage = coverageXml(opts.coverage);
  const methods = f.methods.map((m) =>
    `      <methodStep>\n        <description><para>${escapeXml(m)}</para></description>\n      </methodStep>`).join('\n');
  return `<?xml version="1.0" encoding="utf-8"?>
<eml:eml xmlns:eml="${EML_NAMESPACE}"
         xmlns:dc="http://purl.org/dc/terms/"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="${EML_NAMESPACE} ${EML_SCHEMA}"
         packageId="${escapeXml(opts.packageId)}" system="http://gbif.org" scope="system"
         xml:lang="en">
  <dataset>
    <title xml:lang="en">${escapeXml(f.title)}</title>
${agentXml('creator', f.creator)}
${agentXml('metadataProvider', f.metadataProvider)}
    <pubDate>${escapeXml(opts.pubDate)}</pubDate>
    <language>en</language>
    <abstract>
      <para>${escapeXml(f.abstract)}</para>
    </abstract>
    <keywordSet>
      <keyword>Occurrence</keyword>
      <keywordThesaurus>GBIF Dataset Type Vocabulary: http://rs.gbif.org/vocabulary/gbif/dataset_type.xml</keywordThesaurus>
    </keywordSet>
    <keywordSet>
      <keyword>Observation</keyword>
      <keywordThesaurus>GBIF Dataset Subtype Vocabulary: http://rs.gbif.org/vocabulary/gbif/dataset_subtype.xml</keywordThesaurus>
    </keywordSet>
${intellectualRightsXml(opts.licence)}
${coverage ? coverage + '\n' : ''}${agentXml('contact', f.contact)}
    <methods>
${methods}
    </methods>
  </dataset>
</eml:eml>
`;
}

// ─────────────────────────── the archive ────────────────────────

export interface ArchiveInput {
  observations: SourceObservation[];
  media?: SourceMedia[];
  /** The licence asked for: the dataset licence is never looser than it. */
  requestedLicence: LicenceCode;
  packageId: string;
  pubDate: string;
  /** Only records whose published point is inside [west, south, east, north]. */
  bbox?: [number, number, number, number];
  facts?: DatasetFacts;
}

export interface Archive {
  files: { name: string; content: string }[];
  records: number;
  multimedia: number;
  datasetLicence: LicenceCode;
  /** Observers with at least one record in the archive. */
  observers: Map<string, number>;
}

export function buildArchive(input: ArchiveInput): Archive {
  const rows: OccurrenceRow[] = [];
  const licenceById = new Map<string, LicenceCode>();
  const holderById = new Map<string, string>();
  const observers = new Map<string, number>();
  const kingdoms = new Set<string>();
  let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
  let start = '', end = '';

  for (const o of input.observations) {
    if (!isPublishable(o)) continue;
    if (input.bbox) {
      const pt = readPoint(o.location_public);
      const [w, s, e, n] = input.bbox;
      if (!pt || pt.lng < w || pt.lat < s || pt.lng > e || pt.lat > n) continue;
    }
    const licence = rowLicense(o.license, o.users?.observer_license, input.requestedLicence);
    const row = occurrenceRow(o, licence);
    rows.push(row);
    licenceById.set(o.id, licence);
    holderById.set(o.id, String(row.rightsHolder));
    observers.set(o.observer_id, (observers.get(o.observer_id) ?? 0) + 1);
    if (row.kingdom) kingdoms.add(String(row.kingdom));
    if (typeof row.decimalLatitude === 'number' && typeof row.decimalLongitude === 'number') {
      west = Math.min(west, row.decimalLongitude); east = Math.max(east, row.decimalLongitude);
      south = Math.min(south, row.decimalLatitude); north = Math.max(north, row.decimalLatitude);
    }
    if (!start || o.observed_at < start) start = o.observed_at;
    if (!end || o.observed_at > end) end = o.observed_at;
  }

  const mmRows: MultimediaRow[] = [];
  for (const m of input.media ?? []) {
    const licence = licenceById.get(m.observation_id);
    if (!licence) continue;
    mmRows.push({
      coreId: m.observation_id,
      identifier: m.url,
      type: m.media_type === 'photo' ? 'StillImage' : m.media_type === 'audio' ? 'Sound' : 'MovingImage',
      format: m.mime_type ?? '',
      license: licenseUrl(licence),
      rightsHolder: holderById.get(m.observation_id) ?? '',
      created: m.created_at,
    });
  }

  const datasetLicence = strictestLicence([input.requestedLicence, ...licenceById.values()]);
  const eml = buildEmlXml({
    packageId: input.packageId,
    pubDate: input.pubDate,
    licence: datasetLicence,
    facts: input.facts,
    coverage: {
      bbox: Number.isFinite(west) ? [west, south, east, north] : undefined,
      start: start || undefined,
      end: end || undefined,
      kingdoms: [...kingdoms].sort(),
    },
  });

  const files = [
    { name: 'meta.xml', content: buildMetaXml(mmRows.length > 0) },
    { name: 'eml.xml', content: eml },
    { name: 'occurrence.txt', content: buildTsv(OCCURRENCE_COLUMNS, rows) },
  ];
  if (mmRows.length > 0) files.push({ name: 'multimedia.txt', content: buildTsv(MULTIMEDIA_COLUMNS, mmRows) });
  return { files, records: rows.length, multimedia: mmRows.length, datasetLicence, observers };
}
