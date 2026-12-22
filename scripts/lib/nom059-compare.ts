// Compares two NOM-059 reference lists (CSV, as in docs/specs/infra/reference/)
// and renders a review list for a person: unchanged, moved up or down,
// renamed (with the evidence), added, removed, and "not sure". Every listing
// of each list is in exactly one group, so the sums add up to both totals.
import { parseCsv, publishedName, type Nom059Row } from './nom059-sql';

const RANK: Record<string, number> = { Pr: 1, A: 2, P: 3, E: 4 };
const ENDINGS = ['', 'us', 'a', 'um', 'is', 'e', 'er', 'ra', 'rum', 'ius', 'ia', 'ium'];

/** Lower case, single spaces, no rank words: 'Canis lupus subsp. baileyi' → 'canis lupus baileyi'. */
export function nameKey(name: string): string {
  return name.toLowerCase().replace(/\b(subsp|ssp|var|f)\.\s*/g, '').replace(/\s+/g, ' ').trim();
}

function rowKey(r: Nom059Row): string {
  return r.match_name ? nameKey(r.match_name) : `population|${r.group}|${publishedName(r).toLowerCase()}`;
}

function synonymKeys(r: Nom059Row): Set<string> {
  return new Set(r.synonyms.split(';').map((s) => nameKey(s)).filter(Boolean));
}

function sameEpithet(a: string, b: string): boolean {
  for (const x of ENDINGS) {
    if (!a.endsWith(x)) continue;
    for (const y of ENDINGS) {
      if (!b.endsWith(y)) continue;
      const sa = a.slice(0, a.length - x.length);
      if (sa && sa === b.slice(0, b.length - y.length)) return true;
    }
  }
  return false;
}

function lastEpithet(r: Nom059Row): string {
  const parts = nameKey(r.match_name || publishedName(r)).split(' ');
  return parts[parts.length - 1] ?? '';
}

export type Evidence = 'published synonym' | 'GBIF key';
export interface Pair { old: Nom059Row; neu: Nom059Row; evidence?: Evidence }
export interface Comparison {
  oldTotal: number;
  newTotal: number;
  unchanged: Pair[];
  movedUp: Pair[];
  movedDown: Pair[];
  renamed: Pair[];
  added: Nom059Row[];
  removed: Nom059Row[];
  notSureNew: { row: Nom059Row; why: string }[];
  notSureOld: { row: Nom059Row; why: string }[];
  noGbifMatch: Nom059Row[];
}

export function compare(oldCsv: string, newCsv: string): Comparison {
  const olds = parseCsv(oldCsv);
  const news = parseCsv(newCsv);
  const c: Comparison = {
    oldTotal: olds.length, newTotal: news.length, unchanged: [], movedUp: [], movedDown: [],
    renamed: [], added: [], removed: [], notSureNew: [], notSureOld: [],
    noGbifMatch: news.filter((r) => r.match_name && !r.gbif_key),
  };
  const place = (p: Pair) => {
    const d = (RANK[p.neu.category] ?? 0) - (RANK[p.old.category] ?? 0);
    (p.evidence ? c.renamed : d > 0 ? c.movedUp : d < 0 ? c.movedDown : c.unchanged).push(p);
  };

  // 1. Same name in both lists (one listing per name; a repeated name pairs in order).
  const oldByKey = new Map<string, Nom059Row[]>();
  for (const r of olds) oldByKey.set(rowKey(r), [...(oldByKey.get(rowKey(r)) ?? []), r]);
  const openNew: Nom059Row[] = [];
  for (const r of news) {
    const match = oldByKey.get(rowKey(r))?.shift();
    if (match) place({ old: match, neu: r });
    else openNew.push(r);
  }
  const openOld = [...oldByKey.values()].flat();

  // 2. A rename: linked by a published synonym (either way) or the same GBIF key,
  //    and the link is one to one.
  const links = (n: Nom059Row, o: Nom059Row): Evidence | null => {
    if (synonymKeys(n).has(rowKey(o)) || synonymKeys(o).has(rowKey(n))) return 'published synonym';
    if (n.gbif_key && n.gbif_key === o.gbif_key) return 'GBIF key';
    return null;
  };
  const candNew = new Map<Nom059Row, Nom059Row[]>();
  const candOld = new Map<Nom059Row, Nom059Row[]>();
  for (const n of openNew) {
    for (const o of openOld) {
      if (!links(n, o)) continue;
      candNew.set(n, [...(candNew.get(n) ?? []), o]);
      candOld.set(o, [...(candOld.get(o) ?? []), n]);
    }
  }
  const pairedOld = new Set<Nom059Row>();
  const pairedNew = new Set<Nom059Row>();
  for (const n of openNew) {
    const os = candNew.get(n) ?? [];
    if (os.length === 1 && (candOld.get(os[0]) ?? []).length === 1) {
      c.renamed.push({ old: os[0], neu: n, evidence: links(n, os[0])! });
      pairedOld.add(os[0]);
      pairedNew.add(n);
    }
  }

  // 3. What is left: real only when nothing ties it to the other list.
  const leftOld = openOld.filter((o) => !pairedOld.has(o));
  const leftNew = openNew.filter((n) => !pairedNew.has(n));
  const epithetTwin = (r: Nom059Row, others: Nom059Row[]) =>
    others.find((o) => o.family === r.family && sameEpithet(lastEpithet(o), lastEpithet(r)));
  // A link to a listing already paired by name: a split from it or a merge into it.
  const linkedPaired = (r: Nom059Row, others: Nom059Row[], open: Set<Nom059Row>) =>
    others.find((o) => !open.has(o) && (r.match_name ? links(r, o) || links(o, r) : false));
  const openOldSet = new Set(openOld);
  const openNewSet = new Set(openNew);
  for (const n of leftNew) {
    const tied = linkedPaired(n, olds, openOldSet);
    if ((candNew.get(n) ?? []).length > 1 || (candNew.get(n) ?? []).some((o) => (candOld.get(o) ?? []).length > 1)) {
      c.notSureNew.push({ row: n, why: 'linked to more than one listing (a split or a merge)' });
    } else if (tied) {
      c.notSureNew.push({ row: n, why: `tied to ${publishedName(tied)} (2019, listed in both): a split?` });
    } else if (!n.match_name) {
      c.notSureNew.push({ row: n, why: 'limited to some populations: compare by hand' });
    } else if (!n.gbif_key) {
      c.notSureNew.push({ row: n, why: 'no exact GBIF match, so a rename cannot be ruled out' });
    } else if (epithetTwin(n, leftOld)) {
      c.notSureNew.push({ row: n, why: `same family and epithet as ${publishedName(epithetTwin(n, leftOld)!)} (2019)` });
    } else c.added.push(n);
  }
  for (const o of leftOld) {
    const tied = linkedPaired(o, news, openNewSet);
    if ((candOld.get(o) ?? []).length > 1 || (candOld.get(o) ?? []).some((n) => (candNew.get(n) ?? []).length > 1)) {
      c.notSureOld.push({ row: o, why: 'linked to more than one listing (a split or a merge)' });
    } else if (tied) {
      c.notSureOld.push({ row: o, why: `tied to ${publishedName(tied)} (2026, listed in both): merged into it?` });
    } else if (!o.match_name) {
      c.notSureOld.push({ row: o, why: 'limited to some populations: compare by hand' });
    } else if (!o.gbif_key) {
      c.notSureOld.push({ row: o, why: 'no exact GBIF match, so a rename cannot be ruled out' });
    } else if (epithetTwin(o, leftNew)) {
      c.notSureOld.push({ row: o, why: `same family and epithet as ${publishedName(epithetTwin(o, leftNew)!)} (2026)` });
    } else c.removed.push(o);
  }
  return c;
}

const byName = (a: Nom059Row, b: Nom059Row) =>
  a.group.localeCompare(b.group) || publishedName(a).localeCompare(publishedName(b));
export const mdCell = (s: string) => s.replace(/[\\|]/g, (ch) => '\\' + ch);
const nm = (r: Nom059Row) => `*${mdCell(publishedName(r))}*`;

export function renderComparison(c: Comparison, oldLabel: string, newLabel: string): string {
  const same = c.unchanged.length + c.movedUp.length + c.movedDown.length;
  const out: string[] = [];
  out.push(`# NOM-059: ${oldLabel} → ${newLabel}`, '');
  out.push('Generated by `scripts/compare-nom059.ts` from the two CSV files in this folder. For a person to');
  out.push('review: nothing here changes the app. Every listing of each list is in exactly one group.', '');
  out.push('| Group | ' + oldLabel + ' listings | ' + newLabel + ' listings |', '|---|---:|---:|');
  out.push(`| Same name: unchanged category | ${c.unchanged.length} | ${c.unchanged.length} |`);
  out.push(`| Same name: moved up | ${c.movedUp.length} | ${c.movedUp.length} |`);
  out.push(`| Same name: moved down | ${c.movedDown.length} | ${c.movedDown.length} |`);
  out.push(`| Confirmed rename | ${c.renamed.length} | ${c.renamed.length} |`);
  out.push(`| Real addition | | ${c.added.length} |`);
  out.push(`| Real removal | ${c.removed.length} | |`);
  out.push(`| Not sure | ${c.notSureOld.length} | ${c.notSureNew.length} |`);
  out.push(`| **Total** | **${same + c.renamed.length + c.removed.length + c.notSureOld.length}** | **${same + c.renamed.length + c.added.length + c.notSureNew.length}** |`);
  out.push(`| Listings in the file | ${c.oldTotal} | ${c.newTotal} |`, '');
  out.push('A rename is confirmed only when one listing links to exactly one other, through a published');
  out.push('synonym (in either list) or the same GBIF accepted key. An addition or removal is "real" only');
  out.push('when nothing ties it to the other list: no synonym, no shared GBIF key, a GBIF match of its own,');
  out.push('and no listing of the same family with the same epithet. Everything else is "not sure".', '');

  const pairTable = (title: string, pairs: Pair[], withEvidence: boolean) => {
    out.push(`## ${title} (${pairs.length})`, '');
    if (!pairs.length) { out.push('None.', ''); return; }
    out.push(withEvidence ? `| Group | ${oldLabel} | ${newLabel} | Category | Evidence |` : `| Group | Name | Category |`);
    out.push(withEvidence ? '|---|---|---|---|---|' : '|---|---|---|');
    for (const p of [...pairs].sort((a, b) => byName(a.neu, b.neu))) {
      const cat = p.old.category === p.neu.category ? p.neu.category : `${p.old.category} → ${p.neu.category}`;
      out.push(withEvidence
        ? `| ${p.neu.group} | ${nm(p.old)} | ${nm(p.neu)} | ${cat} | ${p.evidence} |`
        : `| ${p.neu.group} | ${nm(p.neu)} | ${cat} |`);
    }
    out.push('');
  };
  const rowTable = (title: string, rows: Nom059Row[]) => {
    out.push(`## ${title} (${rows.length})`, '');
    if (!rows.length) { out.push('None.', ''); return; }
    out.push('| Group | Name | Category |', '|---|---|---|');
    for (const r of [...rows].sort(byName)) out.push(`| ${r.group} | ${nm(r)} | ${r.category} |`);
    out.push('');
  };
  const unsure = (title: string, rows: { row: Nom059Row; why: string }[]) => {
    out.push(`## ${title} (${rows.length})`, '');
    if (!rows.length) { out.push('None.', ''); return; }
    out.push('| Group | Name | Category | Why |', '|---|---|---|---|');
    for (const { row, why } of [...rows].sort((a, b) => byName(a.row, b.row))) {
      out.push(`| ${row.group} | ${nm(row)} | ${row.category} | ${mdCell(why)} |`);
    }
    out.push('');
  };

  pairTable('Moved up', c.movedUp, false);
  pairTable('Moved down', c.movedDown, false);
  pairTable('Confirmed renames', c.renamed, true);
  rowTable(`Real additions (in ${newLabel} only)`, c.added);
  rowTable(`Real removals (in ${oldLabel} only)`, c.removed);
  unsure(`Not sure: ${newLabel} listings`, c.notSureNew);
  unsure(`Not sure: ${oldLabel} listings`, c.notSureOld);
  rowTable(`${newLabel} names with no exact GBIF match (also counted above)`, c.noGbifMatch);
  return out.join('\n');
}
