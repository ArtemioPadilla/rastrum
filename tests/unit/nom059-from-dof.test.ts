/**
 * scripts/nom059-from-dof.py on small pages shaped like the DOF's: a wrapped
 * line is joined, and anything the rules don't cover stops the run instead
 * of being dropped or written wrong.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCsv } from '../../scripts/lib/nom059-sql';

const HEAD = ['Familia', 'Género', 'Especie', 'Categoría Infraespecífica', 'Nombre infraespecífico', 'Autor',
  'Sinonimia', 'Nombres comunes', 'Distribución', 'Categoría de riesgo'];
const tr = (cells: string[]) => `<tr>${cells.map((c) => `<td><div><span>${c}</span><br> </div></td>`).join('')}</tr>`;
const page = (rows: string[][]) =>
  `<html><body><table>${tr(['AVES'])}${tr(HEAD)}${rows.map(tr).join('')}</table></body></html>`;

function run(rows: string[][]) {
  const dir = mkdtempSync(join(tmpdir(), 'nom059-'));
  writeFileSync(join(dir, 'p.html'), page(rows));
  const r = spawnSync('python3', ['-I', 'scripts/nom059-from-dof.py', join(dir, 'p.html'), '--out', join(dir, 'o.csv'),
    '--gbif-cache', join(dir, 'c.json'), '--skip-gbif'], { encoding: 'utf8' });
  let out: Record<string, string>[] = [];
  try { out = parseCsv(readFileSync(join(dir, 'o.csv'), 'utf8')); } catch { /* not written */ }
  return { status: r.status, stderr: r.stderr, rows: out };
}

const ok = ['Tinamidae', 'Tinamus', 'major', '', '', '(Gmelin, 1789)', 'Tinamus a, Tinamus b', 'tinamú', '', 'A'];

describe('nom059-from-dof.py', () => {
  it('writes a listing and joins a wrapped line to it', () => {
    const r = run([ok, ['', '', '', '', '', '', 'Tinamus c', 'mayor', '', '']]);
    expect(r.status).toBe(0);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].synonyms).toBe('Tinamus a; Tinamus b Tinamus c');
    expect(r.rows[0].common_names).toBe('tinamú mayor');
    expect(r.rows[0].match_name).toBe('Tinamus major');
  });

  it('a row with the wrong number of cells stops the run', () => {
    expect(run([ok, ok.slice(0, 9)]).status).not.toBe(0);
  });

  it('a wrapped line with text in a name or category cell stops the run', () => {
    expect(run([ok, ['', '', 'minor', '', '', '', '', '', '', '']]).status).not.toBe(0);
    expect(run([ok, ['', '', '', '', '', '', '', '', '', 'P']]).status).not.toBe(0);
  });

  it('a family cell that is not a family name stops the run, unless it is a listed correction', () => {
    expect(run([['TinamidaeFoo', ...ok.slice(1)]]).status).not.toBe(0);
    const fixed = run([['actaceae', ...ok.slice(1)]]);
    expect(fixed.status).toBe(0);
    expect(fixed.rows[0].family).toBe('Cactaceae');
  });

  it('an unknown category stops the run', () => {
    expect(run([[...ok.slice(0, 9), 'X']]).status).not.toBe(0);
  });
});
