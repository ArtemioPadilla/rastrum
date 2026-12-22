/**
 * Client-side parallel identifier cascade.
 *
 * Runs every available identifier (PlantNet, Claude Haiku, Phi-3.5-vision)
 * in parallel and returns the **first responder with confidence ≥ 0.5**.
 * If no identifier crosses the threshold, returns the highest-confidence
 * response with `uncertain: true`. If everything fails, returns
 * `{ kind: 'all_failed', errors }` for a single consolidated error.
 *
 * The previous implementation ran PlantNet, then waited for 403/404, then
 * started Claude — adding ~7 s latency for non-plant photos. Running in
 * parallel and racing on confidence is closer to user expectation: "fast,
 * and right when it can be."
 *
 * This module is pure orchestration — the actual HTTP calls live behind
 * the runner functions you pass in. That keeps the unit tests free of
 * network mocks.
 */
import { errorMessage } from './error-message';

export interface UnifiedIdResult {
  /** Stable plugin id (`plantnet`, `claude_haiku`, `webllm_phi35_vision`). */
  source: string;
  scientific_name: string;
  common_name: string | null;
  confidence: number;
  alternates: Array<{ scientific_name: string; common_name: string | null; score: number }>;
  /** Optional human-readable note (e.g. "general VLM, treat as a hint"). */
  note?: string;
  /** Verbatim raw response, kept for debugging. */
  raw?: unknown;
}

export type IdentifierRunner = (
  file: File,
  signal: AbortSignal,
) => Promise<UnifiedIdResult | null>;

/**
 * Optional taxon hint primed from the quick-taxon chips under the photo
 * upload. Tapping 🐦 routes the cascade away from PlantNet (which only
 * does plants and 403s on birds) and toward the vision LLMs.
 */
export type TaxonHint =
  | 'Plantae'
  | 'Animalia.Aves'
  | 'Animalia.Mammalia'
  | 'Animalia.Insecta'
  | 'Animalia.Reptilia'
  | 'Animalia.Amphibia'
  | 'Animalia.Actinopterygii'
  | 'Animalia.Arachnida'
  | 'Fungi';

export interface RunParallelIdentifyOptions {
  /** Plugin-id → runner. Pass only the runners that should compete. */
  runners: Record<string, IdentifierRunner>;
  /** Confidence floor for "winner". Defaults to 0.5. */
  threshold?: number;
  /** Wall-clock cap (ms) before we give up on slow runners. Default 30s. */
  timeoutMs?: number;
  /** When set, runners are filtered/ordered by `filterRunnersByHint`. */
  taxonHint?: TaxonHint | null;
  /**
   * When true (new user with 0 accepted IDs), lower the confidence threshold
   * to 0.3 and mark results as provisional instead of uncertain (#898).
   * Shows a 'waiting for community confirmation' label to reduce first-obs anxiety.
   */
  isNewUser?: boolean;
}

/**
 * Filter the runner set by a taxonomic hint. Pure helper extracted so the
 * mapping is unit-testable without a real cascade.
 *
 * Rules:
 *   - Plantae:        keep PlantNet primary, keep all others.
 *   - Animalia.*:     drop PlantNet (it's plant-only and 403s on non-plants).
 *   - Fungi:          drop PlantNet (tree of life is wrong).
 *   - null / unset:   no-op, return the input unchanged.
 *
 * The "primary"/"prefer" intent is encoded just by *which runners are kept*
 * — the cascade then races the survivors and the first to cross the
 * confidence threshold wins.
 */
export function filterRunnersByHint(
  runners: Record<string, IdentifierRunner>,
  hint: TaxonHint | null | undefined,
): Record<string, IdentifierRunner> {
  if (!hint) return runners;
  const out: Record<string, IdentifierRunner> = {};
  const keepPlantNet = hint === 'Plantae';
  for (const [id, runner] of Object.entries(runners)) {
    if (id === 'plantnet' && !keepPlantNet) continue;
    out[id] = runner;
  }
  return out;
}

export interface IdentifyAttempt {
  /** Runner/plugin id. */
  source: string;
  scientific_name: string | null;
  common_name?: string | null;
  confidence: number;
  /** Set only when this runner threw / errored. */
  error?: string;
}

export type ParallelIdentifyOutcome =
  | { kind: 'winner'; result: UnifiedIdResult; uncertain: false; attempts: IdentifyAttempt[] }
  | { kind: 'uncertain'; result: UnifiedIdResult; uncertain: true; attempts: IdentifyAttempt[] }
  | { kind: 'provisional'; result: UnifiedIdResult; uncertain: false; awaitingConfirmation: true; attempts: IdentifyAttempt[] }
  | { kind: 'all_failed'; errors: Record<string, string>; attempts: IdentifyAttempt[] };

/**
 * Run every supplied identifier in parallel.
 *
 * Resolution rules:
 *   - As soon as a runner returns a result with `confidence >= threshold`
 *     (default 0.5), we abort the others and resolve with `kind: 'winner'`.
 *   - Otherwise we wait for all to settle, then return the highest-
 *     confidence response with `kind: 'uncertain'` (or `all_failed` if
 *     none succeeded).
 *
 * The caller owns the AbortController for cancellation from the UI side
 * (the function creates a child controller internally for the cancel
 * race; passing `external: AbortSignal` aborts the whole batch).
 */
/** Confidence floor used for new users to show a provisional ID. */
export const NEW_USER_PROVISIONAL_THRESHOLD = 0.3;

export async function runParallelIdentify(
  file: File,
  opts: RunParallelIdentifyOptions,
  external?: AbortSignal,
): Promise<ParallelIdentifyOutcome> {
  const isNewUser = opts.isNewUser ?? false;
  // New users get a lower confidence threshold so they see something
  // meaningful instead of 'uncertain' on their very first identification.
  const threshold = opts.threshold ?? (isNewUser ? NEW_USER_PROVISIONAL_THRESHOLD : 0.5);
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const filteredRunners = filterRunnersByHint(opts.runners, opts.taxonHint ?? null);
  const entries = Object.entries(filteredRunners);
  if (entries.length === 0) {
    return { kind: 'all_failed', errors: { _: 'no runners' }, attempts: [] };
  }

  const internalCtrl = new AbortController();
  const onExternalAbort = () => internalCtrl.abort();
  if (external) external.addEventListener('abort', onExternalAbort);
  const timeoutId = setTimeout(() => internalCtrl.abort(), timeoutMs);

  const results: Array<{ id: string; result: UnifiedIdResult }> = [];
  const errors: Record<string, string> = {};

  let winner: { id: string; result: UnifiedIdResult } | null = null;

  const promises = entries.map(([id, runner]) =>
    runner(file, internalCtrl.signal)
      .then((r) => {
        if (r && r.confidence >= threshold && !winner) {
          winner = { id, result: r };
          internalCtrl.abort();
        } else if (r) {
          results.push({ id, result: r });
        }
      })
      .catch((err: unknown) => {
        errors[id] = errorMessage(err);
      }),
  );

  try {
    await Promise.allSettled(promises);
  } finally {
    clearTimeout(timeoutId);
    if (external) external.removeEventListener('abort', onExternalAbort);
  }

  const buildAttempts = (): IdentifyAttempt[] => {
    const out: IdentifyAttempt[] = [];
    if (winner) {
      const w = winner as { id: string; result: UnifiedIdResult };
      out.push({ source: w.id, scientific_name: w.result.scientific_name, common_name: w.result.common_name, confidence: w.result.confidence });
    }
    for (const { id, result } of results) {
      out.push({ source: id, scientific_name: result.scientific_name, common_name: result.common_name, confidence: result.confidence });
    }
    for (const [id, message] of Object.entries(errors)) {
      out.push({ source: id, scientific_name: null, confidence: 0, error: message });
    }
    return out;
  };

  if (winner) {
    const winResult = (winner as { id: string; result: UnifiedIdResult }).result;
    // If this win is only because the new-user lower threshold was applied
    // AND confidence is below the standard threshold, mark it as provisional.
    if (isNewUser && winResult.confidence < 0.5) {
      return { kind: 'provisional', result: winResult, uncertain: false, awaitingConfirmation: true, attempts: buildAttempts() };
    }
    return { kind: 'winner', result: winResult, uncertain: false, attempts: buildAttempts() };
  }

  if (results.length > 0) {
    results.sort((a, b) => b.result.confidence - a.result.confidence);
    return { kind: 'uncertain', result: results[0].result, uncertain: true, attempts: buildAttempts() };
  }

  return { kind: 'all_failed', errors, attempts: buildAttempts() };
}

// ─────────────── JSON parsing helpers (shared with vision fallback) ───────────────

/**
 * Strip a Markdown code fence and grab the first JSON object substring.
 * Used by both the Claude vision and Phi-vision JSON-locked prompts —
 * Phi sometimes adds a preamble; Claude occasionally wraps in ```json.
 */
export function extractJsonObject(raw: string): string | null {
  if (!raw) return null;
  const stripped = raw.replace(/^```(?:json)?\s*|\s*```\s*$/g, '').trim();
  const match = stripped.match(/\{[\s\S]*\}/);
  return match ? match[0] : null;
}

export interface ParsedVisionJson {
  scientific_name: string;
  common_name: string | null;
  confidence: number;
  alternates: Array<{ scientific_name: string; common_name: string | null; score: number }>;
  note: string | null;
}

interface RawVisionShape {
  top?: string | null;
  scientific_name?: string | null;
  common?: string | null;
  common_name?: string | null;
  common_name_en?: string | null;
  common_name_es?: string | null;
  confidence?: number;
  alternates?: Array<{ sci?: string; scientific_name?: string; common?: string | null; score?: number }>;
  note?: string;
  notes?: string;
}

/**
 * Parse a JSON-locked vision response from either Claude or Phi-3.5-vision
 * into a normalised shape. Returns null when the JSON is unparseable or
 * empty — the caller should fall back to displaying the raw prose.
 */
export function parseVisionJson(raw: string): ParsedVisionJson | null {
  const json = extractJsonObject(raw);
  if (!json) return null;
  let parsed: RawVisionShape;
  try {
    parsed = JSON.parse(json) as RawVisionShape;
  } catch {
    return null;
  }
  const top = parsed.top ?? parsed.scientific_name ?? '';
  if (!top) return null;
  const common =
    parsed.common ??
    parsed.common_name ??
    parsed.common_name_en ??
    parsed.common_name_es ??
    null;
  const confidence = clampConfidence(parsed.confidence);
  const alternates = (parsed.alternates ?? []).slice(0, 4).map((a) => ({
    scientific_name: a.sci ?? a.scientific_name ?? '',
    common_name: a.common ?? null,
    score: clampConfidence(a.score),
  }));
  return {
    scientific_name: top,
    common_name: common,
    confidence,
    alternates,
    note: parsed.note ?? parsed.notes ?? null,
  };
}

function clampConfidence(n: number | undefined): number {
  if (typeof n !== 'number' || !Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}
