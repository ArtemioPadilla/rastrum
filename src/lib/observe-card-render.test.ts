import { describe, it, expect } from 'vitest';
import { renderProgressiveCardHtml, type CardStrings } from './observe-card-render';
import type { CardViewModel } from './observe-card-vm';

const S: CardStrings = {
  analyzing: 'Identifying on your device…',
  identifiedPrefix: 'identified',
  bestGuess: 'best guess',
  lowConfidence: 'low confidence',
  improvedByCloud: 'improved by cloud',
  yourId: 'your ID',
  cloudSuggests: 'The cloud suggests a different identification.',
  unidentified: 'Unidentified',
  willIdentifyOnSync: 'will identify on sync',
  viewTrace: 'view trace',
  provenanceDevice: 'device',
  provenanceCloud: 'cloud',
  provenanceCommunity: 'community',
  actionAffirm: 'yes that is it',
  actionOther: 'no it is another',
  actionReview: 'ask for review',
  actionAdopt: 'adopt',
  actionDismiss: 'dismiss',
  reviewRequestedAck: 'review requested',
  traceColSource: 'Source',
  traceColWhere: 'Where',
  traceColPrediction: 'Prediction',
  traceColConfidence: 'Confidence',
  traceColOutcome: 'Outcome',
  traceWhereDevice: 'device',
  traceWhereCloud: 'cloud',
  traceOutcomePrefilter: 'pre-filter',
  traceOutcomePrimary: 'primary',
  traceOutcomeNonprimary: 'non-primary',
  traceCapped: 'capped floor',
  traceConsensusPending: 'awaiting community validation',
  traceExportJson: 'Export JSON',
  traceNoAttempts: 'no identification attempts yet',
};
const vm = (o: Partial<CardViewModel>): CardViewModel => ({
  state: 'S0', sovereignty: 'none', reviewRequested: false, trace: [], headline: null, sourceLabel: null, ...o,
});

describe('renderProgressiveCardHtml', () => {
  it('S0 shows the analyzing line', () => {
    const h = renderProgressiveCardHtml(vm({ state: 'S0' }), S);
    expect(h).toContain('Identifying on your device');
    expect(h).toContain('data-card-state="S0"');
  });
  it('S1a is the collapsed confident row with headline + sourceLabel + view trace', () => {
    const h = renderProgressiveCardHtml(vm({ state: 'S1a', headline: 'Quercus rugosa', sourceLabel: 'plantnet · 94%' }), S);
    expect(h).toContain('Quercus rugosa');
    expect(h).toContain('plantnet · 94%');
    expect(h).toContain('identified');
    expect(h).toContain('data-card-trace');
    expect(h).toContain('emerald');
  });
  it('S1b is the amber question with provenance strip', () => {
    const h = renderProgressiveCardHtml(vm({ state: 'S1b', headline: 'Quercus sp.' }), S);
    expect(h).toContain('¿Quercus sp.?');
    expect(h).toContain('best guess');
    expect(h).toContain('amber');
    expect(h).toContain('device');
    expect(h).toContain('cloud');
    expect(h).toContain('community');
  });
  it('S2 shows improved-by-cloud with headline + sourceLabel', () => {
    const h = renderProgressiveCardHtml(vm({ state: 'S2', headline: 'Quercus rugosa', sourceLabel: 'plantnet · 94%' }), S);
    expect(h).toContain('Quercus rugosa');
    expect(h).toContain('improved by cloud');
    expect(h).toContain('plantnet · 94%');
  });
  it('S2prime shows the observer ID + a cloud-suggestion box', () => {
    const h = renderProgressiveCardHtml(vm({ state: 'S2prime', headline: 'Quercus crassifolia' }), S);
    expect(h).toContain('Quercus crassifolia');
    expect(h).toContain('your ID');
    expect(h).toContain('The cloud suggests a different identification.');
  });
  it('S3 shows unidentified + will-identify-on-sync, never blocks', () => {
    const h = renderProgressiveCardHtml(vm({ state: 'S3' }), S);
    expect(h).toContain('Unidentified');
    expect(h).toContain('will identify on sync');
  });
  it('S1b renders affirm/other/review action buttons', () => {
    const h = renderProgressiveCardHtml(vm({ state: 'S1b', headline: 'Quercus sp.' }), S);
    expect(h).toContain('data-card-action="affirm"');
    expect(h).toContain('data-card-action="other"');
    expect(h).toContain('data-card-action="review"');
    expect(h).toContain('data-card-actions');
  });
  it('S2prime renders adopt/dismiss action buttons', () => {
    const h = renderProgressiveCardHtml(vm({ state: 'S2prime', headline: 'Quercus crassifolia' }), S);
    expect(h).toContain('data-card-action="adopt"');
    expect(h).toContain('data-card-action="dismiss"');
  });
  it('reviewRequested swaps the review button for an ack on S1b', () => {
    const h = renderProgressiveCardHtml(vm({ state: 'S1b', headline: 'Quercus sp.', reviewRequested: true }), S);
    expect(h).toContain('data-card-review-ack');
    expect(h).not.toContain('data-card-action="review"');
  });
  it('S0 renders no actions row; S1a offers only the correction', () => {
    expect(renderProgressiveCardHtml(vm({ state: 'S0' }), S)).not.toContain('data-card-actions');
    const h = renderProgressiveCardHtml(vm({ state: 'S1a', headline: 'X', sourceLabel: 'p · 9%' }), S);
    expect(h.match(/data-card-action="[a-z]+"/g)).toEqual(['data-card-action="other"']);
  });
  it('shows the common name first and keeps the scientific one; escapes both', () => {
    const h = renderProgressiveCardHtml(vm({ state: 'S1a', headline: 'Dahlia coccinea', commonName: 'dalia <roja>', sourceLabel: 'PlantNet · 91%' }), S);
    expect(h.indexOf('Dalia &lt;roja&gt;')).toBeGreaterThan(-1);
    expect(h.indexOf('Dalia')).toBeLessThan(h.indexOf('Dahlia coccinea'));
    expect(renderProgressiveCardHtml(vm({ state: 'S1b', headline: 'Dahlia coccinea', commonName: 'dalia' }), S)).toContain('dalia');
  });
  it('renders a trace panel with one entry on S1b', () => {
    const h = renderProgressiveCardHtml(vm({
      state: 'S1b', headline: 'Quercus sp.',
      trace: [{ source: 'plantnet', where: 'cloud', scientificName: 'Quercus sp.', confidence: 0.6, outcome: 'primary', capped: false, createdAt: '2026-05-16T00:00:00Z' }],
    }), S);
    expect(h).toContain('data-card-trace-panel');
    expect(h).toContain('data-card-trace-json');
    expect(h).toContain('plantnet');
    expect(h).toContain('awaiting community validation');
  });
  it('flags a capped entry in the trace panel', () => {
    const h = renderProgressiveCardHtml(vm({
      state: 'S1b', headline: 'Quercus sp.',
      trace: [{ source: 'phi_vision', where: 'device', scientificName: 'Quercus sp.', confidence: 0.3, outcome: 'non-primary', capped: true, createdAt: '2026-05-16T00:00:00Z' }],
    }), S);
    expect(h).toContain('capped floor');
  });
  it('shows the no-attempts fallback when trace is empty', () => {
    const h = renderProgressiveCardHtml(vm({ state: 'S1b', headline: 'Quercus sp.', trace: [] }), S);
    expect(h).toContain('no identification attempts yet');
  });
  it('escapes HTML in headline/sourceLabel (no injection)', () => {
    const h = renderProgressiveCardHtml(vm({ state: 'S1a', headline: '<img src=x onerror=1>', sourceLabel: 'a&b' }), S);
    expect(h).not.toContain('<img src=x');
    expect(h).toContain('&lt;img');
    expect(h).toContain('a&amp;b');
  });
});
