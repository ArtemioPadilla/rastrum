#!/usr/bin/env python3
"""NOM-059-SEMARNAT-2026 list of species at risk, from the DOF page, to CSV.

Reads the saved HTML of https://dof.gob.mx/nota_detalle.php?codigo=5808289&fecha=21/12/2026
(untrusted input: run with python3 -I, standard library only) and writes
docs/specs/infra/reference/nom059-2026.csv with the columns of the 2019 file
plus common_names. Prints counts and each correction, never page text.

  curl -s -o /tmp/nom059-2026.html 'https://dof.gob.mx/nota_detalle.php?codigo=5808289&fecha=21/12/2026'
  python3 -I scripts/nom059-from-dof.py /tmp/nom059-2026.html \
      --out docs/specs/infra/reference/nom059-2026.csv --gbif-cache /tmp/nom059-gbif.json

GBIF answers are cached in --gbif-cache (JSON), so a second run makes no
requests. --offline fails on a name missing from the cache.
"""
import argparse
import csv
import hashlib
import io
import json
import re
import sys
import time
import unicodedata
import urllib.parse
import urllib.request
from html.parser import HTMLParser

SOURCE_URL = 'https://dof.gob.mx/nota_detalle.php?codigo=5808289&fecha=21/12/2026'
GROUPS = ['HONGOS', 'PLANTAS', 'INVERTEBRADOS', 'PECES', 'ANFIBIOS', 'REPTILES', 'AVES', 'MAMÍFEROS']
HEADER = ['Familia', 'Género', 'Especie']
CATEGORIES = {'E', 'P', 'A', 'Pr'}
COLUMNS = ['group', 'subgroup', 'family', 'genus', 'species', 'infra_rank', 'infra_name', 'author',
           'category', 'endemic', 'synonyms', 'common_names', 'match_name', 'gbif_key', 'gbif_accepted_name']
RANKS = {'': 'SPECIES', 'subsp.': 'SUBSPECIES', 'var.': 'VARIETY'}
# Family cells that are not a family name in the HTML, each checked against
# the row: text from another row run into the cell, or a missing letter.
FAMILY_FIXES = {
    'SelaginellaceaePolypodium': 'Selaginellaceae',
    'actaceae': 'Cactaceae',
}
FAMILY = re.compile(r'[A-Z][a-z]+(aceae|idae|ae)')
POPULATION = re.compile(r'\bpobl(aci[oó]n(es)?|\.)|\bexclusivamente\b', re.I)


class Tables(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tables, self.cur, self.row, self.cell = [], None, None, None

    def handle_starttag(self, tag, attrs):
        if tag == 'table':
            self.cur = []
            self.tables.append(self.cur)
        elif tag == 'tr' and self.cur is not None:
            self.row = []
            self.cur.append(self.row)
        elif tag in ('td', 'th') and self.row is not None:
            self.cell = []
            self.row.append(self.cell)
        elif tag == 'br' and self.cell is not None:
            self.cell.append(' ')

    def handle_endtag(self, tag):
        if tag in ('td', 'th') and self.cell is not None:
            self.row[-1] = ' '.join(''.join(self.cell).split())
            self.cell = None

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)


def cells(row):
    return [c if isinstance(c, str) else ' '.join(''.join(c).split()) for c in row]


def parse(html):
    """Listings as published, continuation lines joined to their row."""
    p = Tables()
    p.feed(html)
    listings, notes = [], []
    for table in p.tables:
        rows = [cells(r) for r in table]
        if not rows or rows[0][:1] == [] or rows[0][0] not in GROUPS:
            continue
        group, subgroup = rows[0][0], ''
        for r in rows[1:]:
            if len(r) == 1 or (len(r) > 1 and not any(r[1:])):
                if r[0] and r[0] != 'Familia':
                    subgroup = r[0]
                continue
            if r[:3] == HEADER:
                continue
            if len(r) != 10:
                raise SystemExit(f'a {group} row with {len(r)} cells instead of 10')
            fam, gen, sp, irank, iname, auth, syn, com, dist, cat = r
            if not gen:
                if not listings or listings[-1]['group'] != group:
                    raise SystemExit('a continuation line with no listing before it')
                if any((fam, sp, irank, iname, dist, cat)):
                    raise SystemExit(f'a continuation line in {group} with text in a name, distribution or category cell')
                if any(r):
                    prev = listings[-1]
                    for key, val in (('author', auth), ('synonyms', syn), ('common_names', com)):
                        if val:
                            prev[key] = (prev[key] + ' ' + val).strip()
                    notes.append(('continuation joined', prev['published']))
                continue
            if cat not in CATEGORIES:
                raise SystemExit(f'unexpected category value in a {group} row')
            published = ' '.join(x for x in (gen, sp, irank, iname) if x)
            if fam in FAMILY_FIXES:
                notes.append(('family corrected', f'{published}: {fam} -> {FAMILY_FIXES[fam]}'))
                fam = FAMILY_FIXES[fam]
            if not FAMILY.fullmatch(fam):
                raise SystemExit(f'a family name the rules do not cover, in a {group} row')
            listings.append({
                'group': group, 'subgroup': subgroup if group != 'HONGOS' else '', 'family': fam,
                'genus': gen, 'species': sp, 'infra_rank': irank, 'infra_name': iname, 'author': auth,
                'category': cat, 'endemic': 'endémica' if dist.lower().startswith('endémica') else '',
                'synonyms': syn, 'common_names': com, 'published': published, 'dist': dist,
            })
    return listings, notes


def strip_accents(s):
    return ''.join(c for c in unicodedata.normalize('NFD', s) if unicodedata.category(c) != 'Mn')


def match_name(row, notes):
    """The name used for matching, or '' for a listing limited to some populations."""
    gen, sp, irank, iname = row['genus'], row['species'], row['infra_rank'], row['infra_name']
    if POPULATION.search(' '.join((sp, irank, iname))):
        notes.append(('limited to some populations: no match name', row['published']))
        return ''
    fixed = []
    if irank == '.' and not iname:
        irank = ''
        fixed.append('stray "." in the infraspecific rank')
    if gen == sp and irank and irank not in RANKS:
        sp, irank = irank, ''
        fixed.append('genus repeated in the species cell')
    if sp != sp.lower():
        sp = sp.lower()
        fixed.append('capital in the epithet')
    if strip_accents(sp) != sp or strip_accents(iname) != iname:
        sp, iname = strip_accents(sp), strip_accents(iname)
        fixed.append('accent in the epithet')
    sp = re.sub(r'^\([^)]*\)\s*', '', sp)
    name = ' '.join(x for x in (gen, sp, irank, iname) if x)
    if irank not in RANKS:
        raise SystemExit(f'unexpected infraspecific rank in a {row["group"]} row')
    if not re.fullmatch(r'[A-Z][a-z-]+ [a-z-]+( (subsp\.|var\.) [a-z-]+)?', name):
        raise SystemExit(f'a name the rules do not cover, in a {row["group"]} row')
    for f in fixed:
        notes.append((f, f'{row["published"]} -> {name}'))
    row['_rank'] = RANKS[irank]
    return name


def gbif_lookup(name, rank, cache, offline):
    key = f'{rank}|{name}'
    if key not in cache:
        if offline:
            raise SystemExit(f'not in the GBIF cache: {key}')
        q = urllib.parse.urlencode({'name': name, 'rank': rank, 'strict': 'true'})
        req = urllib.request.Request(f'https://api.gbif.org/v1/species/match?{q}',
                                     headers={'User-Agent': 'rastrum-nom059-reference'})
        with urllib.request.urlopen(req, timeout=30) as r:
            cache[key] = json.load(r)
        time.sleep(0.2)
    return cache[key]


def epithets(name):
    return name.split(' ')[1:]


ENDINGS = ('', 'us', 'a', 'um', 'is', 'e', 'er', 'ra', 'rum', 'ius', 'ia', 'ium')


def same_epithet(a, b):
    """Equal up to a Latin gender ending: a genus transfer can turn -us into -a
    or -um (palmatifida, palmatifidum), and that is still the same name."""
    return any(a[:len(a) - len(x)] == b[:len(b) - len(y)] and a[:len(a) - len(x)]
               for x in ENDINGS if a.endswith(x) for y in ENDINGS if b.endswith(y))


def gbif_columns(name, rank, cache, offline):
    """(gbif_key, gbif_accepted_name) under the 2019 rules."""
    m = gbif_lookup(name, rank, cache, offline)
    if m.get('matchType') != 'EXACT' or m.get('rank') != rank:
        return '', ''
    if m.get('status') == 'ACCEPTED':
        return str(m['usageKey']), ''
    if m.get('status') == 'SYNONYM' and m.get('acceptedUsageKey'):
        acc = gbif_lookup_by_key(m['acceptedUsageKey'], cache, offline)
        acc_name = acc.get('canonicalName', '')
        listed = name.replace(' subsp. ', ' ').replace(' var. ', ' ')
        acc_e, listed_e = epithets(acc_name), epithets(listed)
        if acc.get('rank') == rank and len(acc_e) == len(listed_e) and all(map(same_epithet, acc_e, listed_e)):
            return str(m['acceptedUsageKey']), acc_name
    return '', ''


def gbif_lookup_by_key(usage_key, cache, offline):
    key = f'key|{usage_key}'
    if key not in cache:
        if offline:
            raise SystemExit(f'not in the GBIF cache: {key}')
        req = urllib.request.Request(f'https://api.gbif.org/v1/species/{usage_key}',
                                     headers={'User-Agent': 'rastrum-nom059-reference'})
        with urllib.request.urlopen(req, timeout=30) as r:
            cache[key] = json.load(r)
        time.sleep(0.2)
    return cache[key]


def split_names(s):
    return '; '.join(x.strip() for x in s.split(',') if x.strip())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('html')
    ap.add_argument('--out', required=True)
    ap.add_argument('--gbif-cache', required=True)
    ap.add_argument('--offline', action='store_true')
    ap.add_argument('--skip-gbif', action='store_true', help='leave the GBIF columns empty (tests)')
    ap.add_argument('--read-date', default=time.strftime('%Y-%m-%d'))
    a = ap.parse_args()

    raw = open(a.html, 'rb').read()
    sha = hashlib.sha256(raw).hexdigest()
    listings, notes = parse(raw.decode('utf-8', errors='replace'))
    try:
        cache = json.load(open(a.gbif_cache, encoding='utf-8'))
    except FileNotFoundError:
        cache = {}
    try:
        for row in listings:
            row['match_name'] = match_name(row, notes)
            row['gbif_key'], row['gbif_accepted_name'] = (
                gbif_columns(row['match_name'], row['_rank'], cache, a.offline)
                if row['match_name'] and not a.skip_gbif else ('', ''))
            row['synonyms'] = split_names(row['synonyms'])
            row['common_names'] = split_names(row['common_names'])
    finally:
        with open(a.gbif_cache, 'w', encoding='utf-8') as f:
            json.dump(cache, f, ensure_ascii=False, sort_keys=True)

    header = f"""# Lista de Especies en Riesgo attached to NOM-059-SEMARNAT-2026, Proteccion Ambiental-Especies Nativas de
# Mexico de flora y fauna silvestres, Diario Oficial de la Federacion 21/12/2026 (DOF codigo 5808289):
# {SOURCE_URL}
# Source HTML sha256 {sha}, read {a.read_date}. Generated by scripts/nom059-from-dof.py.
# In force from 2027-06-19: Transitorio PRIMERO, "entra en vigor a los ciento ochenta dias naturales
# siguientes de su publicacion". 180 days counted from 2026-12-22 end on 2027-06-19; read as starting on the
# 181st day it would be 2027-06-20, so a one-day doubt remains. Transitorio TERCERO: this list applies until
# SEMARNAT publishes one by secretarial agreement (art. 56 LGVS). It replaces the 2019 list (nom059-anexo-iii-2019.csv).
# An official text of the Mexican federal government (public). Columns group..endemic, synonyms and
# common_names are as published; endemic is the published 'Distribucion' column. Two family cells are
# corrected: {'; '.join(f'{k} -> {v}' for k, v in FAMILY_FIXES.items())}. synonyms and common_names
# are split into single names ('; ' between them); a line the HTML table wrapped onto the next row is joined.
# Where the published cell has no comma between two names they stay one entry, as published.
# match_name, gbif_key and gbif_accepted_name follow the rules of nom059-anexo-iii-2019.csv: match_name is
# the published name except where the HTML has a stray '.', a capital or an accent in an epithet or the genus
# repeated in the species cell; empty when the listing is limited to some populations. gbif_key: exact strict
# match against the GBIF Backbone Taxonomy (GBIF Secretariat, CC BY 4.0, https://doi.org/10.15468/39omei),
# read {a.read_date}, kept at the listing's rank; for a GBIF synonym, key and accepted name are kept only for
# a transfer to another genus with the same epithet.
"""
    buf = io.StringIO()
    w = csv.writer(buf, lineterminator='\n')
    w.writerow(COLUMNS)
    for row in listings:
        w.writerow([row.get(c, '') for c in COLUMNS])
    with open(a.out, 'w', encoding='utf-8', newline='') as f:
        f.write(header + buf.getvalue())

    cats = {c: sum(1 for r in listings if r['category'] == c) for c in ('Pr', 'A', 'P', 'E')}
    print(f'listings: {len(listings)} {cats}')
    print(f'no match name (populations): {sum(1 for r in listings if not r["match_name"])}')
    print(f'gbif_key empty: {sum(1 for r in listings if r["match_name"] and not r["gbif_key"])}')
    print(f'gbif_accepted_name set: {sum(1 for r in listings if r["gbif_accepted_name"])}')
    kinds = {}
    for kind, _ in notes:
        kinds[kind] = kinds.get(kind, 0) + 1
    for kind, n in sorted(kinds.items()):
        print(f'{kind}: {n}')
    for kind, what in notes:
        if kind != 'continuation joined':
            print(f'  {kind}: {what}')


if __name__ == '__main__':
    sys.exit(main())
