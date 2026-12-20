import { brand, title, body, small } from './font-atlas';
import { COPY, formatDate, type Lang } from './copy';
import type { CardData } from './observation';
import { Canvas, fitText, measure, wrapText } from './png';

export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 630;

const BG = 0x0b2a22;
const STRIPE = 0x10b981;
const BRAND = 0x34d399;
const TAGLINE = 0x86efac;
const SPECIES = 0xffffff;
const META = 0xa7f3d0;
const OBSERVER = 0xd1fae5;
const FOOTER = 0x6ee7b7;
const BADGE_BG = 0x3a3416;
const BADGE_FG = 0xfcd34d;

const MARGIN = 72;
const TEXT_WIDTH = CARD_WIDTH - MARGIN * 2;

// data === null renders the generic Rastrum card (unknown, hidden or
// unavailable observation): never an error image in a link preview.
export async function renderCard(data: CardData | null, lang: Lang): Promise<Uint8Array<ArrayBuffer>> {
  const c = COPY[lang];
  const canvas = new Canvas(CARD_WIDTH, CARD_HEIGHT, BG);
  canvas.fillRect(0, 0, CARD_WIDTH, 14, STRIPE);

  const brandW = canvas.drawText(brand, 'Rastrum', MARGIN, 104, BRAND);
  canvas.drawText(small, c.tagline, MARGIN + brandW + 18, 102, TAGLINE);

  if (!data) {
    const lines = wrapText(title, c.siteDescription, TEXT_WIDTH, 3);
    lines.forEach((line, i) => canvas.drawText(title, line, MARGIN, 260 + i * 86, SPECIES));
  } else {
    const species = data.scientificName ?? c.unidentified;
    const lines = wrapText(title, species, TEXT_WIDTH, 2);
    lines.forEach((line, i) => canvas.drawText(title, line, MARGIN, 250 + i * 86, SPECIES));

    let y = 250 + (lines.length - 1) * 86 + 84;
    const date = formatDate(data.observedAt, lang);
    const meta = [date, data.region].filter(Boolean).join('  ·  ');
    if (meta) {
      canvas.drawText(body, fitText(body, meta, TEXT_WIDTH), MARGIN, y, META);
      y += 52;
    }
    const who = data.observer ? c.observedBy(data.observer) : c.anonymous;
    canvas.drawText(body, fitText(body, who, TEXT_WIDTH), MARGIN, Math.max(y, 470), OBSERVER);

    if (data.sensitive) {
      const label = c.sensitive;
      const padX = 18;
      const w = Math.min(TEXT_WIDTH, measure(small, label) + padX * 2);
      const x = CARD_WIDTH - MARGIN - w;
      const top = CARD_HEIGHT - 110;
      canvas.fillRect(x, top, w, 48, BADGE_BG);
      canvas.strokeRect(x, top, w, 48, 2, BADGE_FG);
      canvas.drawText(small, fitText(small, label, w - padX * 2), x + padX, top + 32, BADGE_FG);
    }
  }

  canvas.drawText(small, 'rastrum.org', MARGIN, CARD_HEIGHT - 52, FOOTER);
  return canvas.toPng();
}

