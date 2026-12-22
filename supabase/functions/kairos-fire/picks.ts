/**
 * The decisions kairos-fire makes for one person: whether rain warrants the
 * after-rain prompt, who is in the day-3 window, and the day-3 text. No
 * runtime imports, so vitest and Deno both load the real code.
 */
import { tzLocalDate } from '../_shared/sun.ts';
import type { RainLookup } from '../_shared/weather.ts';

export const AFTER_RAIN_THRESHOLD_MM = 5;
const DAY_MS = 24 * 60 * 60 * 1_000;

/** Whether a prompt already went out today, in the person's timezone. */
export function sentToday(tz: string, lastSentAt: string | null, now: Date): boolean {
  return !!lastSentAt && tzLocalDate(tz, new Date(lastSentAt)) === tzLocalDate(tz, now);
}

/** true / false, or 'unknown' when the cell's rain could not be read this run. */
export function pickAfterRain(params: {
  cell: string | null; rain: RainLookup | null; tz: string; lastSentAt: string | null; now: Date;
}): boolean | 'unknown' {
  const { cell, rain, tz, lastSentAt, now } = params;
  if (sentToday(tz, lastSentAt, now)) return false;
  // No observed location: rain at a fallback point says nothing about the user.
  if (!cell) return false;
  const mm = rain?.mm.get(cell);
  if (mm === undefined) return 'unknown';
  return mm >= AFTER_RAIN_THRESHOLD_MM;
}

/** Accounts created between 4 and 3 days before `now` get the day-3 nudge. */
export function day3SignupWindow(now: Date): { from: string; to: string } {
  return {
    from: new Date(now.getTime() - 4 * DAY_MS).toISOString(),
    to: new Date(now.getTime() - 3 * DAY_MS).toISOString(),
  };
}

export function buildDay3Nudge(lang: 'en' | 'es', weatherContext?: string | null): { title: string; body: string; url: string } {
  const weatherLine = weatherContext ? `\n${weatherContext}` : '';
  return lang === 'es'
    ? {
        title: '¡Sal a explorar! 🌿',
        body: `Ya llevas 3 días en Rastrum y aún no has registrado tu primera observación.${weatherLine} ¿Qué hay afuera hoy?`,
        url: '/es/observar/',
      }
    : {
        title: 'Go explore! 🌿',
        body: `You've been on Rastrum for 3 days but haven't logged your first observation yet.${weatherLine} What's out there today?`,
        url: '/en/observe/',
      };
}
