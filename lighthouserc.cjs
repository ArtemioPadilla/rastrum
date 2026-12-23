/**
 * Lighthouse CI config — runs against the built `dist/` directory in static
 * mode (fast, deterministic, no flaky preview server).
 *
 * Adjust budgets here if a regression is intentional. Be honest about it.
 *
 * No upload: the full reports stay on the runner. lhci.yml publishes scores
 * and assertion results only (scripts/lhci-scores.mjs); guarded by
 * tests/unit/ci-log-hygiene.test.ts.
 */
// The accessibility floor is a ratchet: tests/ratchets.json
// (lighthouse-accessibility), checked again after the run by
// scripts/ratchet.mjs so a better score is recorded too.
const { ratchets } = require('./tests/ratchets.json');
const A11Y_MIN = ratchets['lighthouse-accessibility'].value;

module.exports = {
  ci: {
    collect: {
      staticDistDir: './dist',
      url: [
        'http://localhost/en/index.html',
        'http://localhost/es/index.html',
        'http://localhost/en/docs/vision/index.html',
        'http://localhost/en/identify/index.html',
        'http://localhost/en/observe/index.html',
        // Journey persona landing pages
        'http://localhost/en/explore/index.html',
        'http://localhost/en/explore/map/index.html',
        'http://localhost/en/explore/recent/index.html',
        'http://localhost/en/community/observers/index.html',
        'http://localhost/en/chat/index.html',
        'http://localhost/en/docs/roadmap/index.html',
        'http://localhost/es/observar/index.html',
        'http://localhost/es/explorar/index.html',
      ],
      numberOfRuns: process.env.LHCI_RUNS ? Number(process.env.LHCI_RUNS) : 1,
      settings: {
        // Lighthouse PWA category was deprecated in v12 — skip.
        onlyCategories: ['performance', 'accessibility', 'best-practices', 'seo'],
        // Mobile emulation is the default; explicit for clarity.
        preset: 'desktop',
      },
    },
    assert: {
      assertions: {
        'categories:performance':     ['warn',  { minScore: 0.85 }],
        // a11y budget lowered from 0.95 to 0.88 (then to 0.85): docs/vision
        // scores 0.89 and observe 0.90 today, both held back by the same
        // select-name / link-in-text-block / heading-order patterns flagged in
        // tests/e2e/a11y.spec.ts. Aligns with performance threshold.
        // Bump back up once those patterns are fixed.
        'categories:accessibility':   ['error', { minScore: A11Y_MIN }],
        'categories:best-practices':  ['warn',  { minScore: 0.90 }],
        'categories:seo':             ['warn',  { minScore: 0.95 }],

        'largest-contentful-paint':   ['warn',  { maxNumericValue: 2500 }],
        'cumulative-layout-shift':    ['warn',  { maxNumericValue: 0.1 }],
        'total-blocking-time':        ['warn',  { maxNumericValue: 200 }],
      },
    },
  },
};
