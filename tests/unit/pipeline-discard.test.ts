/**
 * "Remove this photo" throws the observation away while its pipeline may
 * still be running. discardPipelineState() must stop that pipeline from
 * saving itself back, or the next visit offers to resume what was removed.
 */
import 'fake-indexeddb/auto';
import { describe, it, expect } from 'vitest';
import {
  clearPipelineState, discardPipelineState, loadPipelineState, savePipelineState, type PipelineState,
} from '../../src/lib/pipeline-engine';

const state = (status: PipelineState['status']): PipelineState => ({
  id: 'p1', createdAt: 0, files: [], nodes: [], mode: 'full', status,
});

describe('discardPipelineState', () => {
  it('saves normally until discarded, then a running pipeline cannot save itself back', async () => {
    await savePipelineState(state('processing'));
    expect((await loadPipelineState('__latest__'))?.status).toBe('processing');

    discardPipelineState();
    await clearPipelineState('__latest__');
    await savePipelineState(state('done'));

    expect(await loadPipelineState('__latest__')).toBeNull();
  });
});
