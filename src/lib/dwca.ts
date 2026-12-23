/**
 * Darwin Core Archive builders, re-exported from the one implementation the
 * export-dwca Edge Function runs (supabase/functions/export-dwca/archive.ts),
 * so the Vitest suite (./dwca.test.ts) tests the code that ships and there
 * is no second copy to keep in step.
 *
 * Spec: docs/specs/modules/06-darwin-core.md
 *       docs/gbif-ipt.md (operator notes and GBIF's requirements)
 */
export * from '../../supabase/functions/export-dwca/archive.ts';
export * from '../../supabase/functions/export-dwca/occurrence.ts';
export * from '../../supabase/functions/export-dwca/dataset.ts';
