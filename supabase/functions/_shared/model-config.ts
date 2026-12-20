/**
 * Model identifiers read from env, with today's values as defaults (S10).
 *
 * Providers retire model ids on their own schedule; with the ids hardcoded a
 * retirement meant a code change + deploy, and until then cloud ID silently
 * degraded to PlantNet-only. Each id below can now be swapped with
 * `supabase secrets set NAME=value` (no redeploy of the code needed beyond the
 * secret refresh). Unset or blank env keeps the default, so behaviour is
 * unchanged until an operator opts in.
 *
 * Safe to import from Node (vitest): the env reader tolerates a missing
 * `Deno` global and a denied env permission.
 */

/** Read an env var; undefined when unset, blank, or not readable here. */
export function readEnv(name: string): string | undefined {
  try {
    const deno = (globalThis as { Deno?: { env?: { get(k: string): string | undefined } } }).Deno;
    const v = deno?.env?.get(name);
    if (typeof v !== 'string') return undefined;
    const trimmed = v.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

/** Comma-separated env list → trimmed non-empty entries. */
export function readEnvList(name: string): string[] {
  const raw = readEnv(name);
  if (!raw) return [];
  return raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
}

export const MODEL_DEFAULTS = {
  /** Anthropic model used when a credential has no preferred_model, and for
   *  the BYO-key path in `identify`. */
  claude: 'claude-haiku-4-5',
  /** Bedrock model id used when the credential's model is empty. */
  bedrock: 'us.anthropic.claude-haiku-4-5-v1:0',
} as const;

export const MODEL_ENV = {
  claude: 'VISION_DEFAULT_CLAUDE_MODEL',
  bedrock: 'VISION_DEFAULT_BEDROCK_MODEL',
} as const;

/** Default Anthropic model (`VISION_DEFAULT_CLAUDE_MODEL`). */
export function defaultClaudeModel(): string {
  return readEnv(MODEL_ENV.claude) ?? MODEL_DEFAULTS.claude;
}

/** Default Bedrock model id (`VISION_DEFAULT_BEDROCK_MODEL`). */
export function defaultBedrockModel(): string {
  return readEnv(MODEL_ENV.bedrock) ?? MODEL_DEFAULTS.bedrock;
}

/** `VISION_DEFAULT_MODEL_API_KEY`, `…_GEMINI_API_KEY`, … per credential kind. */
export function perKindModelEnv(kind: string): string {
  return `VISION_DEFAULT_MODEL_${kind.toUpperCase()}`;
}

/** `VISION_EXTRA_MODELS_API_KEY`, … — extra accepted `preferred_model` ids. */
export function extraModelsEnv(kind: string): string {
  return `VISION_EXTRA_MODELS_${kind.toUpperCase()}`;
}
