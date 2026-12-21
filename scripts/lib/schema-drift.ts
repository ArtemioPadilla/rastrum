// Schema drift report: production's catalog against a fresh apply of
// docs/specs/infra/supabase-schema.sql. Pure parsing, diffing and
// allowlist matching; the I/O is in scripts/schema-drift.ts, the
// fingerprints come from scripts/sql/schema-fingerprint.sql.
//
// A fingerprint line is `<kind>|<qualified name>|<md5 or empty>`. Only
// kinds and names are ever printed: the md5s stand in for definitions,
// which never leave the database (Actions logs are public).

export type Fingerprints = Map<string, string>;

export interface Drift {
  /** In production, not in a fresh apply of the schema file. */
  onlyProd: string[];
  /** In the schema file, missing from production. */
  onlyFile: string[];
  /** In both, with a different definition. */
  different: string[];
}

const KIND_RE = /^[a-z_]{1,32}$/;

/** `kind name` — the printable key of a fingerprint line. */
export function keyOf(kind: string, name: string): string {
  return `${kind} ${name}`;
}

/**
 * Parses psql -At output of schema-fingerprint.sql. The name may itself
 * contain '|' (a quoted identifier), so kind is up to the first '|' and the
 * fingerprint after the last. Throws on a malformed or duplicate line:
 * a half-read fingerprint must not look like drift.
 */
export function parseFingerprints(text: string): Fingerprints {
  const out: Fingerprints = new Map();
  const lines = text.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.length > 0);
  for (const [i, line] of lines.entries()) {
    const a = line.indexOf('|');
    const b = line.lastIndexOf('|');
    if (a <= 0 || b <= a) throw new Error(`fingerprint line ${i + 1} is malformed`);
    const kind = line.slice(0, a);
    const name = line.slice(a + 1, b);
    const fp = line.slice(b + 1);
    if (!KIND_RE.test(kind) || name.length === 0 || !/^([0-9a-f]{32})?$/.test(fp)) {
      throw new Error(`fingerprint line ${i + 1} is malformed`);
    }
    const key = keyOf(kind, name);
    if (out.has(key)) throw new Error(`fingerprint line ${i + 1} repeats an object`);
    out.set(key, fp);
  }
  return out;
}

export function diffFingerprints(prod: Fingerprints, file: Fingerprints): Drift {
  const onlyProd: string[] = [];
  const onlyFile: string[] = [];
  const different: string[] = [];
  for (const [k, fp] of prod) {
    if (!file.has(k)) onlyProd.push(k);
    else if (file.get(k) !== fp) different.push(k);
  }
  for (const k of file.keys()) if (!prod.has(k)) onlyFile.push(k);
  const sort = (xs: string[]) => xs.sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  return { onlyProd: sort(onlyProd), onlyFile: sort(onlyFile), different: sort(different) };
}

// ── Allowlist ────────────────────────────────────────────────────────────

export type DriftList = 'only-in-production' | 'only-in-schema' | 'different' | 'any';

export interface AllowEntry {
  line: number;
  list: DriftList;
  kind: string;
  pattern: string;
  regex: RegExp;
}

const LISTS: DriftList[] = ['only-in-production', 'only-in-schema', 'different', 'any'];

/**
 * Format, one entry per line:
 *   <list> <kind> <name pattern>  # justification: <why>
 * <list> is only-in-production, only-in-schema, different or any. In the
 * name pattern `*` matches any run of characters. Every entry needs a
 * non-empty `# justification:`; a missing one is an error, not a pass.
 */
export function parseAllowlist(text: string): AllowEntry[] {
  const out: AllowEntry[] = [];
  for (const [i, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const j = line.indexOf('# justification:');
    if (j < 0 || line.slice(j + '# justification:'.length).trim() === '') {
      throw new Error(`allowlist line ${i + 1} has no "# justification:"`);
    }
    const parts = line.slice(0, j).trim().split(/\s+/);
    const [list, kind, ...rest] = parts;
    const pattern = rest.join(' ');
    if (!LISTS.includes(list as DriftList) || !KIND_RE.test(kind ?? '') || pattern === '') {
      throw new Error(`allowlist line ${i + 1} must be "<list> <kind> <name pattern>  # justification: …"`);
    }
    const regex = new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    out.push({ line: i + 1, list: list as DriftList, kind, pattern, regex });
  }
  return out;
}

function allowed(entries: AllowEntry[], list: DriftList, key: string, used: Set<AllowEntry>): boolean {
  const sp = key.indexOf(' ');
  const kind = key.slice(0, sp);
  const name = key.slice(sp + 1);
  const hit = entries.find((e) => (e.list === 'any' || e.list === list) && e.kind === kind && e.regex.test(name));
  if (hit) used.add(hit);
  return hit !== undefined;
}

export interface DriftReport {
  unexplained: Drift;
  explained: Drift;
  /** Allowlist entries that matched nothing (stale; worth removing). */
  unused: AllowEntry[];
}

export function applyAllowlist(drift: Drift, entries: AllowEntry[]): DriftReport {
  const used = new Set<AllowEntry>();
  const split = (keys: string[], list: DriftList) => {
    const yes: string[] = [];
    const no: string[] = [];
    for (const k of keys) (allowed(entries, list, k, used) ? yes : no).push(k);
    return [yes, no] as const;
  };
  const [pe, pu] = split(drift.onlyProd, 'only-in-production');
  const [fe, fu] = split(drift.onlyFile, 'only-in-schema');
  const [de, du] = split(drift.different, 'different');
  return {
    unexplained: { onlyProd: pu, onlyFile: fu, different: du },
    explained: { onlyProd: pe, onlyFile: fe, different: de },
    unused: entries.filter((e) => !used.has(e)),
  };
}

export const driftCount = (d: Drift) => d.onlyProd.length + d.onlyFile.length + d.different.length;

/** Markdown for $GITHUB_STEP_SUMMARY and the log: kinds and names only. */
export function renderReport(r: DriftReport, counts: { prod: number; file: number }): string {
  const section = (title: string, keys: string[]) =>
    keys.length === 0
      ? [`### ${title}: none`, '']
      : [`### ${title} (${keys.length})`, '', '```', ...keys, '```', ''];
  const u = r.unexplained;
  const e = r.explained;
  const lines = [
    `## Schema drift: ${driftCount(u) === 0 ? 'none unexplained' : `${driftCount(u)} unexplained`}`,
    '',
    `Objects compared: ${counts.prod} in production, ${counts.file} from a fresh apply of the schema file.`,
    `Unexplained: ${u.onlyProd.length} only in production, ${u.onlyFile.length} only in the schema file, ${u.different.length} different.`,
    `Allowlisted: ${e.onlyProd.length} only in production, ${e.onlyFile.length} only in the schema file, ${e.different.length} different.`,
    '',
    ...section('Only in production', u.onlyProd),
    ...section('Only in the schema file', u.onlyFile),
    ...section('Different', u.different),
  ];
  if (r.unused.length > 0) {
    lines.push(`### Allowlist entries that matched nothing (${r.unused.length})`, '', '```',
      ...r.unused.map((x) => `line ${x.line}: ${x.list} ${x.kind} ${x.pattern}`), '```', '');
  }
  return lines.join('\n');
}

// ── Explain (production-only objects) ────────────────────────────────────

/** Kinds the explain query has facts for. */
export const EXPLAINED_KINDS = ['index', 'function', 'procedure', 'aggregate', 'table'] as const;

/** The production-only objects worth explaining, as the explain query's `targets`. */
export function explainTargets(r: DriftReport): Array<{ kind: string; name: string }> {
  return r.unexplained.onlyProd
    .map((k) => ({ kind: k.slice(0, k.indexOf(' ')), name: k.slice(k.indexOf(' ') + 1) }))
    .filter((t) => (EXPLAINED_KINDS as readonly string[]).includes(t.kind));
}

export type ExplainFacts = Map<string, Array<[string, string]>>;

const FACT_RE = /^[a-z_]{1,32}$/;

/**
 * Parses scripts/sql/schema-drift-explain.sql output
 * (`<kind> <name>|<fact>|<value>`). Values are names, booleans and counts;
 * a line of any other shape is an error rather than something printed.
 */
export function parseExplain(text: string): ExplainFacts {
  const out: ExplainFacts = new Map();
  const lines = text.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.length > 0);
  for (const [i, line] of lines.entries()) {
    const b = line.lastIndexOf('|');
    const a = line.lastIndexOf('|', b - 1);
    const obj = line.slice(0, a);
    const fact = line.slice(a + 1, b);
    const value = line.slice(b + 1);
    if (a <= 0 || !/^[a-z_]{1,32} \S/.test(obj) || !FACT_RE.test(fact) || value.length > 2000) {
      throw new Error(`explain line ${i + 1} is malformed`);
    }
    const facts = out.get(obj) ?? [];
    facts.push([fact, value]);
    out.set(obj, facts);
  }
  return out;
}

export function renderExplain(targets: Array<{ kind: string; name: string }>, facts: ExplainFacts | null): string {
  if (targets.length === 0) return '';
  const lines = ['## Explain: production-only objects', ''];
  if (facts === null) return [...lines, 'Explain query did not run.', ''].join('\n');
  for (const t of targets) {
    const key = keyOf(t.kind, t.name);
    lines.push(`- \`${key}\``);
    const f = facts.get(key);
    if (!f || f.length === 0) lines.push('  - no facts (object not found)');
    else for (const [fact, value] of f) lines.push(`  - ${fact}: ${value}`);
  }
  lines.push('');
  return lines.join('\n');
}
