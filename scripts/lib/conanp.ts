/**
 * Finds the current shapefile of Mexico's federal protected areas on
 * CONANP's download page. Its name carries the number of areas and a date
 * (`232-ANP_ITRF08_19162026.zip`), so it changes with every edition: the
 * link is read from the page, from the card titled exactly
 * "Áreas Naturales Protegidas".
 *
 * Terms: the data is national-interest information that CONANP must publish
 * as open data (INEGI agreement 14/III/2022), and Mexico's open data guide
 * asks only that the source be cited. docs/runbooks/protected-areas.md.
 */
export const CONANP_PAGE = 'https://sig.conanp.gob.mx/shape';

const CARD_TITLE = 'areas naturales protegidas';

function plain(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export interface Edition { url: string; label: string }

export function findShapefile(html: string, page = CONANP_PAGE): Edition {
  // Each card is a title, a date label and a link, in that order.
  const titles = [...html.matchAll(/<h5\b[^>]*>([\s\S]*?)<\/h5>/gi)];
  for (const [i, t] of titles.entries()) {
    if (plain(t[1]) !== CARD_TITLE) continue;
    const card = html.slice(t.index + t[0].length, titles[i + 1]?.index ?? html.length);
    const href = card.match(/<a\b[^>]*\bhref="([^"]+\.zip)"/i)?.[1];
    if (!href) break;
    const url = new URL(href, page);
    if (url.protocol !== 'https:' || url.host !== new URL(page).host) {
      throw new Error(`The protected-areas link points outside ${new URL(page).host}`);
    }
    return { url: url.href, label: plain(card.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1] ?? '') };
  }
  throw new Error(`No shapefile link under "Áreas Naturales Protegidas" on ${page}: the page may have changed`);
}

/** The one shapefile inside the archive. */
export function shapefileMember(entries: string[]): string {
  const shp = entries.filter((e) => /\.shp$/i.test(e));
  if (shp.length !== 1) throw new Error(`Expected one .shp in the archive, found ${shp.length}`);
  return shp[0];
}
