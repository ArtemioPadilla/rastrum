#!/usr/bin/env node
// Fails a pull request whose title, body or commit messages put a GitHub
// closing keyword (close/fix/resolve and their -s/-d forms, optional colon)
// before a reference to an OPEN pull request or an `ops-alert` issue in this
// repo. GitHub closes those at merge under the merging token's user: a
// commit saying "smoke-nightly fix: #1215" closed PR #1215 on 2026-12-20.
// Plain issues stay allowed, since closing them is the usual intent.
//
// Run by .github/workflows/pr-references.yml (env): GH_TOKEN, REPO=owner/name,
// PR_NUMBER, PR_TITLE, PR_BODY.
// Prints the matched references and why they fail, nothing else.

const KEYWORD = String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?[ \t]*`;
const TARGET = String.raw`(?:([\w.-]+\/[\w.-]+)#(\d+)|#(\d+)|https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+))`;
const PATTERN = new RegExp(KEYWORD + TARGET, 'gi');

/**
 * @param {string} text
 * @param {string} repo owner/name of this repository
 * @returns {{ keyword: string, number: number }[]} references to this repo
 */
export function findClosingRefs(text, repo) {
  const out = [];
  for (const m of String(text ?? '').matchAll(PATTERN)) {
    const other = m[1] ?? m[4];
    if (other && other.toLowerCase() !== repo.toLowerCase()) continue;
    const number = Number(m[2] ?? m[3] ?? m[5]);
    out.push({ keyword: m[0].trim(), number });
  }
  return out;
}

/**
 * @param {{ number: number, state: string, pull_request?: unknown, labels?: { name: string }[] }} item
 * @returns {string | null} why closing it is not allowed, or null
 */
export function forbiddenReason(item) {
  if (item.state !== 'open') return null;
  if (item.pull_request) return 'open pull request';
  if ((item.labels ?? []).some((l) => l.name === 'ops-alert')) return 'open ops-alert issue';
  return null;
}

async function gh(path) {
  const res = await fetch(`https://api.github.com/${path}`, {
    headers: {
      Authorization: `Bearer ${process.env.GH_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub API ${res.status} for ${path}`);
  return res.json();
}

async function main() {
  const { REPO, PR_NUMBER, PR_TITLE = '', PR_BODY = '' } = process.env;
  if (!REPO || !PR_NUMBER) throw new Error('REPO and PR_NUMBER are required');

  const sources = [
    ['PR title', PR_TITLE],
    ['PR body', PR_BODY],
  ];
  for (let page = 1; page <= 3; page++) {
    const commits = await gh(`repos/${REPO}/pulls/${PR_NUMBER}/commits?per_page=100&page=${page}`);
    if (!commits?.length) break;
    for (const c of commits) sources.push([`commit ${c.sha.slice(0, 7)}`, c.commit.message]);
    if (commits.length < 100) break;
  }

  const bad = [];
  const seen = new Map();
  for (const [where, text] of sources) {
    for (const ref of findClosingRefs(text, REPO)) {
      if (!seen.has(ref.number)) {
        const item = await gh(`repos/${REPO}/issues/${ref.number}`);
        seen.set(ref.number, item ? forbiddenReason(item) : null);
      }
      const reason = seen.get(ref.number);
      if (reason) bad.push(`${where}: "${ref.keyword}" would close #${ref.number} (${reason})`);
    }
  }

  if (bad.length) {
    for (const b of bad) console.log(`::error::${b}`);
    console.log('Write "see #N" or "refs #N" instead, unless closing it at merge is intended.');
    process.exit(1);
  }
  console.log(`No closing keyword targets an open PR or ops-alert issue (${sources.length} texts checked).`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.log(`::error::${err.message}`);
    process.exit(1);
  });
}
