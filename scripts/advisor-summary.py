#!/usr/bin/env python3
"""Summarise Supabase advisor responses for db-advisor-smoke.

Usage: advisor-summary.py --accepted FILE KIND=RESPONSE.json [KIND=...]

A finding whose cache_key is listed in the accepted file (exact match, one
per line, each with a "# justification") does not fail the run. Only lint
names, levels and counts are printed: Actions logs of this repo are public,
so cache keys and table names of findings that are NOT accepted never
appear. A listed key missing from every response is a ::warning:: (stale
entry), not a failure: the advisor endpoints are experimental.
Exit 1 on any unaccepted ERROR, a malformed accepted file, or a response
that is not {"lints": [...]}.
"""
import collections
import json
import sys


class ConfigError(Exception):
    pass


def parse_accepted(text):
    accepted = {}
    for n, raw in enumerate(text.splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith('#'):
            continue
        key, sep, why = line.partition('#')
        key = key.strip()
        if not sep or not why.strip():
            raise ConfigError(f'accepted file line {n}: an entry needs a "# justification"')
        if ' ' in key or '\t' in key:
            raise ConfigError(f'accepted file line {n}: one cache_key per line')
        if key in accepted:
            raise ConfigError(f'accepted file line {n}: duplicate entry')
        accepted[key] = why.strip()
    return accepted


def summarise(responses, accepted):
    """responses: list of (kind, parsed JSON). Returns (lines, exit_code)."""
    errors = collections.Counter()
    warns = collections.Counter()
    ok = collections.Counter()
    seen = set()
    total = 0
    for kind, data in responses:
        findings = data.get('lints') if isinstance(data, dict) else None
        if not isinstance(findings, list):
            keys = sorted(data) if isinstance(data, dict) else type(data).__name__
            return [f'::error::Unexpected advisors/{kind} response shape (keys: {keys})'], 1
        total += len(findings)
        for f in findings:
            name = f'{kind}/{f.get("name") or "unknown"}'
            key = f.get('cache_key')
            if isinstance(key, str) and key in accepted:
                seen.add(key)
                ok[name] += 1
                continue
            level = str(f.get('level') or '').upper()
            if level == 'ERROR':
                errors[name] += 1
            elif level == 'WARN':
                warns[name] += 1

    lines = []
    for n, c in sorted(ok.items()):
        lines.append(f'{n} accepted: {c}')
    for key in sorted(set(accepted) - seen):
        lines.append(f'::warning::stale accepted entry (not in any response): {key}')
    for n, c in sorted(warns.items()):
        lines.append(f'::warning::advisor WARN {n} x{c}')
    for n, c in sorted(errors.items()):
        lines.append(f'::error::advisor ERROR {n} x{c}')
    lines.append(
        f'Database Advisor: {total} finding(s), {sum(ok.values())} accepted, '
        f'{sum(warns.values())} warn(s), {sum(errors.values())} error(s). '
        'Details: Supabase dashboard -> Advisors.'
    )
    return lines, (1 if errors else 0)


def main(argv):
    if len(argv) < 3 or argv[0] != '--accepted':
        print('usage: advisor-summary.py --accepted FILE KIND=RESPONSE.json ...')
        return 2
    try:
        with open(argv[1]) as fh:
            accepted = parse_accepted(fh.read())
    except ConfigError as e:
        print(f'::error::{e}')
        return 1
    responses = []
    for spec in argv[2:]:
        kind, _, path = spec.partition('=')
        with open(path) as fh:
            responses.append((kind, json.load(fh)))
    lines, code = summarise(responses, accepted)
    print('\n'.join(lines))
    return code


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
