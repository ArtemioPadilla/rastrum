/**
 * The species suggestion Observe takes from its address (species pages and
 * chat's "Save as observation"): any rank an identifier returns, never free
 * text.
 */
import { describe, it, expect } from 'vitest';
import { parseSuggestedSpecies } from '../../src/lib/observe-species-param';

const sci = (name: string) => parseSuggestedSpecies(`?${new URLSearchParams({ species: name })}`)?.scientificName ?? null;

describe('parseSuggestedSpecies', () => {
  it('takes a genus, a species and names below it', () => {
    expect(sci('Agave')).toBe('Agave');
    expect(sci('Puma concolor')).toBe('Puma concolor');
    expect(sci('Quercus rugosa var. glabra')).toBe('Quercus rugosa var. glabra');
    expect(sci('Ursus americanus subsp. eremicus')).toBe('Ursus americanus subsp. eremicus');
    expect(sci('Mentha × piperita')).toBe('Mentha × piperita');
  });

  it('still refuses what is not a scientific name', () => {
    for (const bad of ['jaguar', 'Visit x.com', 'Puma concolor!', 'A', 'Puma Concolor', 'Puma concolor var.']) {
      expect(sci(bad), bad).toBeNull();
    }
  });
});
