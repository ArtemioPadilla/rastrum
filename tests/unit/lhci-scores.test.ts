import { describe, it, expect } from 'vitest';
// @ts-expect-error plain .mjs script, no type declarations
import { pagePath, scoreRows, assertionRows, summaryMarkdown } from '../../scripts/lhci-scores.mjs';

const MARK = ['m4rk', 'er'].join('');

describe('lhci-scores', () => {
  it('keeps the page path only: no host, query or fragment', () => {
    expect(pagePath(`http://localhost/en/explore/recent/index.html?id=${MARK}#x`)).toBe('/en/explore/recent/index.html');
    expect(pagePath('not a url')).toBe('(unreadable)');
    expect(pagePath(`http://localhost/${MARK}%22%3E`)).toBe('(unreadable)');
  });

  it('turns reports into path + four scores, nothing from audits', () => {
    const report = {
      finalDisplayedUrl: 'http://localhost/en/index.html',
      categories: {
        performance: { score: 0.913 },
        accessibility: { score: 1 },
        'best-practices': { score: null },
        seo: { score: 0.9 },
      },
      audits: { 'network-requests': { details: { items: [{ url: `https://db.example/rest/v1/x?id=eq.${MARK}` }] } } },
      fullPageScreenshot: { screenshot: { data: `data:image/webp;base64,${MARK}` } },
    };
    const rows = scoreRows([report]);
    expect(rows).toEqual([{ path: '/en/index.html', performance: 91, accessibility: 100, 'best-practices': null, seo: 90 }]);
    expect(JSON.stringify(rows)).not.toContain(MARK);
  });

  it('keeps assertion verdicts as fixed words and numbers', () => {
    const rows = assertionRows([
      { name: 'minScore', auditId: 'categories', auditProperty: 'performance', level: 'warn', passed: false,
        expected: 0.85, actual: 0.72, values: [0.72], url: `http://localhost/en/explore/map/index.html?q=${MARK}` },
      { name: 'maxLength', auditId: MARK.toUpperCase(), level: 'error', passed: false, expected: 0, actual: 3,
        url: 'http://localhost/en/index.html', message: MARK },
    ]);
    expect(rows).toEqual([
      { path: '/en/explore/map/index.html', audit: 'categories:performance', type: 'minScore', level: 'warn', passed: false, expected: 0.85, actual: 0.72 },
      { path: '/en/index.html', audit: '(other)', type: 'maxLength', level: 'error', passed: false, expected: 0, actual: 3 },
    ]);
    expect(JSON.stringify(rows)).not.toContain(MARK);
    expect(assertionRows(null)).toEqual([]);
  });

  it('summarises scores and the assertions not met', () => {
    const md = summaryMarkdown(
      [{ path: '/en/index.html', performance: 91, accessibility: 100, 'best-practices': 100, seo: 90 }],
      [{ path: '/en/index.html', audit: 'total-blocking-time', type: 'maxNumericValue', level: 'warn', passed: false, expected: 200, actual: 705.0771 }],
    );
    expect(md).toContain('| /en/index.html | 91 | 100 | 100 | 90 |');
    expect(md).toContain('1 assertion(s) not met:');
    expect(md).toContain('- warn /en/index.html total-blocking-time maxNumericValue: 705.08 (limit 200)');
  });
});
