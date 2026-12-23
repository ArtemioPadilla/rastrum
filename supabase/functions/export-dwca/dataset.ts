/**
 * Dataset-level facts for eml.xml that only the owner can confirm.
 *
 * Every entry of OWNER_FIELDS is a value the owner must check before the
 * first publication to GBIF (docs/gbif-ipt.md, "Before the first
 * publication"); a test keeps that checklist and this list in step. The
 * publishing organisation itself is not an EML element: GBIF takes it from
 * the registration, which needs an endorsing organisation.
 */

export interface Agent {
  organizationName: string;
  positionName?: string;
  email?: string;
  onlineUrl?: string;
}

export const OWNER_FIELDS = ['creator', 'contact', 'metadataProvider', 'title', 'abstract'] as const;

export interface DatasetFacts {
  title: string;
  abstract: string;
  /** OWNER: who made the dataset; GBIF shows it as the author. */
  creator: Agent;
  /** OWNER: who answers questions about the data; the mailbox must exist. */
  contact: Agent;
  /** OWNER: who wrote this metadata. */
  metadataProvider: Agent;
  methods: string[];
}

const RASTRUM: Agent = {
  organizationName: 'Rastrum',
  positionName: 'Data manager',
  email: 'data@rastrum.org',
  onlineUrl: 'https://rastrum.org',
};

export const DATASET: DatasetFacts = {
  title: 'Rastrum biodiversity observations',
  abstract:
    'Biodiversity observations recorded by members of the public with the Rastrum app, mostly in Latin America. ' +
    'Each record is a photo or sound recording of an organism, with the date, the place and an identification ' +
    'made by the observer, by other members or by an automated model. Locations of sensitive species are ' +
    'generalized to a grid cell or withheld, as stated in each record.',
  creator: RASTRUM,
  contact: RASTRUM,
  metadataProvider: RASTRUM,
  methods: [
    'An observer records an organism with a phone or camera: one or more photos or a sound recording, the date and time, and the GPS position with its accuracy.',
    'The identification is suggested by automated models (named in identifiedBy) and confirmed or corrected by the observer and other members; research grade means members agreed on it.',
    'Where a species is sensitive (Mexican NOM-059 or CITES listing) or the observer asked for it, the published point is the centre of a grid cell (0.1 degree, 0.2 degree or 5 km) and coordinateUncertaintyInMeters covers the whole cell; for the most sensitive records no coordinates are published. informationWithheld and dataGeneralizations say so in each record.',
    'Only observations that the Rastrum website shows to the public are included: none hidden by moderation, none withdrawn by the observer, and none from a private profile. People are named by their public username only.',
  ],
};
