/**
 * Pure builder for the audit "view trace" panel. One row per real
 * identification attempt (maps to identifications rows + cascade filter
 * outcomes), sorted oldest-first, with a typed outcome and a capped flag
 * for honest research-grade-floor messaging. See spec
 * docs/superpowers/specs/2026-05-16-observe-ai-progressive-card-design.md.
 */

import { isCappedSource } from './confidence-ceiling';

// "Capped" comes from the single confidence-ceiling table: on-device sources
// whose ceiling keeps them at or under the research-grade floor (EfficientNet,
// MegaDetector, Phi in both its ids, Gemma, SpeciesNet). Cloud sources are
// not capped.

export interface IdAttempt {
  source: string;
  where: 'device' | 'cloud';
  scientificName: string | null;
  confidence: number;
  isPrimary: boolean;
  createdAt: string;
  filteredLabel?: string;
}

export type TraceOutcome = 'pre-filter' | 'primary' | 'non-primary';

export interface TraceEntry {
  source: string;
  where: 'device' | 'cloud';
  scientificName: string | null;
  confidence: number;
  outcome: TraceOutcome;
  capped: boolean;
  createdAt: string;
}

export function buildAuditTrace(attempts: IdAttempt[]): TraceEntry[] {
  return [...attempts]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((a) => ({
      source: a.source,
      where: a.where,
      scientificName: a.scientificName,
      confidence: a.confidence,
      outcome: a.filteredLabel ? 'pre-filter' : a.isPrimary ? 'primary' : 'non-primary',
      capped: isCappedSource(a.source),
      createdAt: a.createdAt,
    }));
}
