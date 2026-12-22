import { describe, it, expect, vi } from 'vitest';
import type { CascadeAttemptEvent, CascadeOptions } from '../../src/lib/identifiers/cascade';
import type { IdentifyInput } from '../../src/lib/identifiers/types';

// Each identifier reports one attempt state; startCascadeWithGraph (#592)
// turns each into a graph node.
const attempts: CascadeAttemptEvent[] = [
  { id: 'starting-id', state: 'starting' },
  { id: 'accepted-id', state: 'accepted' },
  { id: 'rejected-id', state: 'rejected' },
  { id: 'failed-id', state: 'failed', error: 'boom' },
  { id: 'skipped-id', state: 'skipped' },
  { id: 'filtered-id', state: 'filtered', reason: 'not a bird' },
];

vi.mock('../../src/lib/identifiers', () => ({
  runCascade: async (_input: IdentifyInput, options: CascadeOptions) => {
    for (const ev of attempts) options.onAttempt?.(ev);
    return { best: null, attempts: [] };
  },
}));

const { startCascadeWithGraph } = await import('../../src/lib/pipeline-engine');

describe('pipeline-engine: attempt → node state map (#592)', () => {
  it.each([
    ['starting', 'running'],
    ['accepted', 'done'],
    ['rejected', 'rejected'],
    ['failed',   'failed'],
    ['skipped',  'skipped'],
    ['filtered', 'aborted'],
  ])('%s → %s', async (attempt, nodeState) => {
    const { nodes } = await startCascadeWithGraph({
      fileId: 'f1',
      input: {} as IdentifyInput,
      options: { media: 'photo' },
      baseNodes: [],
    });
    const node = nodes.find((n) => n.id === `identify-f1-${attempt}-id`);
    expect(node?.state).toBe(nodeState);
  });
});
