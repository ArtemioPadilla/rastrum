/**
 * Pure helpers for the chat attachment flow (photo / audio).
 *
 * Kept side-effect free so they can be unit-tested without a browser:
 *   - `buildCascadeInterpretationPrompt(...)` — produces the prompt sent to
 *     Llama-3.2-1B after the identifier cascade returns a structured result.
 *   - `buildVisionFallbackPrompt(...)` — for the Claude Haiku vision-LLM
 *     fallback when the cascade fails.
 *   - `handOffToObserve(...)` — "Save as observation": the attachment goes
 *     where Observe takes it in (observe-handoff.ts).
 */
import type { Locale } from './local-ai-helpers';
import { clearHandoff, stashHandoff } from './observe-handoff';

export type AttachmentKind = 'photo' | 'audio';

/**
 * One identifier candidate as it appears in `cascadeResult.attempts` after
 * the cascade has run. We only keep the fields we actually need for the
 * interpretation prompt.
 */
export interface CascadeCandidate {
  scientific_name: string;
  common_name_en?: string | null;
  common_name_es?: string | null;
  family?: string | null;
  kingdom?: string | null;
  confidence: number;
  source: string;
}

export interface BuildPromptOptions {
  /** What the user uploaded — 'photo' or 'audio recording' phrasing. */
  kind: AttachmentKind;
  /** What the user typed alongside the attachment. May be empty. */
  userText: string;
  /** Locale for the natural-language reply. */
  locale: Locale;
  /** Top match returned by the cascade. */
  best: CascadeCandidate;
  /** Optional next 2-4 candidates for "other top matches". */
  alternates?: CascadeCandidate[];
}

/** Builds the Llama prompt that turns a structured cascade result into prose. */
export function buildCascadeInterpretationPrompt(opts: BuildPromptOptions): string {
  const kindLabel = opts.kind === 'photo' ? 'photo' : 'audio recording';
  const language = opts.locale === 'es' ? 'Spanish' : 'English';
  const userText = opts.userText.trim() || (opts.locale === 'es' ? '¿qué es esto?' : 'what is this?');
  const pct = Math.round((opts.best.confidence ?? 0) * 100);
  const common = pickCommonName(opts.best, opts.locale);
  const altLines = (opts.alternates ?? [])
    .filter(a => a.scientific_name && a.scientific_name !== opts.best.scientific_name)
    .slice(0, 4)
    .map(a => `${a.scientific_name} (${Math.round((a.confidence ?? 0) * 100)}%)`)
    .join(', ');

  const lines: string[] = [];
  lines.push(`The user uploaded a ${kindLabel} and asked: "${userText}"`);
  lines.push('Identification cascade returned:');
  lines.push(`  Top species: ${opts.best.scientific_name || '(unknown)'} (${pct}%, source: ${opts.best.source})`);
  if (common) lines.push(`  Common name: ${common}`);
  const taxLine = [opts.best.family, opts.best.kingdom].filter(Boolean).join(', ');
  if (taxLine) lines.push(`  Taxonomy: ${taxLine}`);
  if (altLines) lines.push(`  Other top matches: ${altLines}`);
  lines.push('');
  lines.push(`In ${language}, write a brief 2-4 sentence reply that:`);
  lines.push('  - Confirms the identification in plain language');
  lines.push('  - Adds one interesting natural-history fact about the species (only if confident)');
  lines.push('  - Suggests a follow-up question or action');
  lines.push('Do not invent details. If confidence is below 40%, say so explicitly.');
  return lines.join('\n');
}

export interface VisionFallbackOpts {
  userText: string;
  locale: Locale;
}

/** Prompt for the Phi-3.5-vision / Claude vision fallback. */
export function buildVisionFallbackPrompt(opts: VisionFallbackOpts): string {
  const language = opts.locale === 'es' ? 'Spanish' : 'English';
  const userText = opts.userText.trim() || (opts.locale === 'es' ? '¿qué es esto?' : 'what is this?');
  return [
    'Look at this photo.',
    `The user asked: "${userText}".`,
    `Reply in ${language}, 2-4 sentences.`,
    'If you can identify the species or describe what is happening, do so.',
    'If not, say what you can see and what you cannot.',
  ].join(' ');
}

function pickCommonName(c: CascadeCandidate, locale: Locale): string | null {
  const es = c.common_name_es ?? null;
  const en = c.common_name_en ?? null;
  if (locale === 'es') return es ?? en ?? null;
  return en ?? es ?? null;
}

// ───────────────────────── Follow-up suggestion chips ─────────────────────────

export interface ChatSuggestion {
  /** Short label rendered on the chip. */
  label: string;
  /** Prompt inserted into the textarea (and auto-submitted). */
  prompt: string;
}

export interface SuggestionContext {
  locale: Locale;
  /** Top species from the cascade if the previous turn produced an ID. */
  scientificName?: string | null;
  /** Localised common name to enrich chip labels when present. */
  commonName?: string | null;
}

/**
 * Build 3 follow-up suggestion chips for after an assistant turn.
 *
 * When a species is in scope (`scientificName` set), chips are personalised
 * with the species name. Otherwise we fall back to generic chips that work
 * even on the very first turn.
 */
export function buildChatSuggestions(ctx: SuggestionContext): ChatSuggestion[] {
  const isEs = ctx.locale === 'es';
  const sci = (ctx.scientificName ?? '').trim();
  const display = (ctx.commonName ?? '').trim() || sci;

  if (sci) {
    if (isEs) {
      return [
        {
          label: `¿Es ${display} venenosa?`,
          prompt: `¿Es ${sci} venenosa o peligrosa para humanos o mascotas?`,
        },
        {
          label: `¿Cómo distingo a ${display} de especies similares?`,
          prompt: `¿Cómo puedo distinguir a ${sci} de especies similares en campo?`,
        },
        {
          label: `Hábitat típico de ${display}`,
          prompt: `Describe el hábitat típico de ${sci} y dónde es más probable encontrarla.`,
        },
      ];
    }
    return [
      {
        label: `Is ${display} poisonous?`,
        prompt: `Is ${sci} poisonous or dangerous to humans or pets?`,
      },
      {
        label: `How do I tell ${display} apart from similar species?`,
        prompt: `How can I tell ${sci} apart from similar species in the field?`,
      },
      {
        label: `Typical habitat of ${display}`,
        prompt: `Describe the typical habitat of ${sci} and where I'm most likely to find it.`,
      },
    ];
  }

  if (isEs) {
    return [
      { label: '¿Es venenosa?', prompt: '¿Esta especie es venenosa o peligrosa?' },
      { label: '¿Cómo la distingo?', prompt: '¿Cómo la distingo de otras especies similares?' },
      { label: 'Hábitat típico', prompt: '¿Cuál es su hábitat típico?' },
    ];
  }
  return [
    { label: 'Is it poisonous?', prompt: 'Is this species poisonous or dangerous?' },
    { label: 'How do I tell it apart?', prompt: 'How do I tell it apart from similar species?' },
    { label: 'Typical habitat', prompt: 'What is its typical habitat?' },
  ];
}

// ───────────────────────── Observe-page handoff ─────────────────────────

export interface ObserveHandoff {
  /** The attachment's object URL, alive for as long as the chat page is. */
  blobUrl: string;
  mime: string;
  kind: AttachmentKind;
  scientificName?: string | null;
  commonName?: string | null;
  /** Observe's path in the page's language, e.g. '/es/observar/'. */
  observePath: string;
}

/**
 * Chat's "Save as observation". The attachment is stashed for Observe, which
 * takes it in like a picked file; the species goes as `?species=&name=`, a
 * suggestion Observe asks about before saving it as the person's own ID
 * (observe-species-param.ts), so a machine guess is never saved as theirs.
 * Returns where to go. If the file cannot be stashed, Observe still opens
 * with the suggestion.
 */
export async function handOffToObserve(o: ObserveHandoff): Promise<string> {
  try {
    // A turn restored from history has no file any more (empty URL): the
    // suggestion still goes, the page's own HTML must not.
    if (!/^(blob|data):/.test(o.blobUrl)) throw new Error('no file');
    const blob = await (await fetch(o.blobUrl)).blob();
    const type = o.mime || blob.type || (o.kind === 'audio' ? 'audio/webm' : 'image/jpeg');
    if (!type.startsWith(o.kind === 'audio' ? 'audio/' : 'image/')) throw new Error('not the attachment');
    const ext = (type.split('/')[1] ?? '').split(/[;+]/)[0] || (o.kind === 'audio' ? 'webm' : 'jpg');
    await stashHandoff([new File([blob], `chat-${o.kind}.${ext}`, { type })]);
  } catch {
    // The suggestion still goes, but never with files from an earlier share.
    await clearHandoff().catch(() => {});
  }
  const sci = (o.scientificName ?? '').trim();
  if (!sci) return o.observePath;
  const q = new URLSearchParams({ species: sci });
  if (o.commonName?.trim()) q.set('name', o.commonName.trim());
  return `${o.observePath}?${q}`;
}
