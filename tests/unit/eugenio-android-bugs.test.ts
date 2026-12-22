/**
 * Tests for the bugs reported by Eugenio (Oaxaca, Android 10, Chrome 147)
 * on 2026-05-09.
 *
 * Bug 1: makeDropTarget filterFiles crashes when DataTransfer includes
 *        undefined/null entries — "Cannot read properties of undefined
 *        (reading 'type')".
 *
 * Bug 2: triageFile should handle File objects with empty/missing .type
 *        (Android Chrome sometimes omits MIME type for gallery picks).
 *
 * Bug 3: pipeline escape hatch — pipelineState.status should be marked
 *        'failed' (not left as 'processing') when the escape is triggered,
 *        so resumePipeline() won't retry on next reload.
 */

import { describe, it, expect } from 'vitest';
import {
  triageFile, pipelineCanResume, skipPipeline, type PipelineState,
} from '../../src/lib/pipeline-engine';
import { filterDroppedFiles as filterFiles } from '../../src/lib/make-drop-target';

// ── triageFile ────────────────────────────────────────────────────────────

describe('triageFile — Android Chrome defensive cases', () => {
  function makeFile(name: string, type: string): File {
    return new File(['x'], name, { type });
  }

  it('classifies image/* as photo', () => {
    expect(triageFile(makeFile('photo.jpg', 'image/jpeg'))).toBe('photo');
    expect(triageFile(makeFile('photo.png', 'image/png'))).toBe('photo');
    expect(triageFile(makeFile('photo.webp', 'image/webp'))).toBe('photo');
  });

  it('classifies audio/* as audio', () => {
    expect(triageFile(makeFile('recording.m4a', 'audio/mp4'))).toBe('audio');
    expect(triageFile(makeFile('bird.mp3', 'audio/mpeg'))).toBe('audio');
  });

  it('classifies video/* as video', () => {
    expect(triageFile(makeFile('clip.mp4', 'video/mp4'))).toBe('video');
  });

  it('falls back to extension when MIME is empty (Android Chrome gallery)', () => {
    // Android Chrome 147 sometimes serves files with type='' from the gallery
    expect(triageFile(makeFile('photo.jpg', ''))).toBe('photo');
    expect(triageFile(makeFile('photo.heic', ''))).toBe('photo');
    expect(triageFile(makeFile('audio.m4a', ''))).toBe('audio');
    expect(triageFile(makeFile('video.mp4', ''))).toBe('video');
  });

  it('returns unknown for unrecognized file without type', () => {
    expect(triageFile(makeFile('data.bin', ''))).toBe('unknown');
  });

  it('handles File with undefined type gracefully', () => {
    // Simulate Android DataTransfer edge case: file.type is undefined
    const f = makeFile('photo.jpg', '');
    Object.defineProperty(f, 'type', { get: () => undefined });
    // Should not throw — falls back to extension sniff
    expect(() => triageFile(f as File)).not.toThrow();
    // Extension .jpg → photo
    expect(triageFile(f as File)).toBe('photo');
  });
});

// ── makeDropTarget's file filter ──────────────────────────────────────────

describe('filterDroppedFiles — null/undefined file entries', () => {
  it('filters out null entries without throwing', () => {
    const files = [null, new File(['x'], 'a.jpg', { type: 'image/jpeg' }), undefined];
    expect(() => filterFiles(files)).not.toThrow();
    expect(filterFiles(files)).toHaveLength(1);
  });

  it('filters out undefined entries without throwing', () => {
    const files = [undefined, undefined, new File(['x'], 'b.mp3', { type: 'audio/mpeg' })];
    expect(filterFiles(files)).toHaveLength(1);
    expect(filterFiles(files)[0].name).toBe('b.mp3');
  });

  it('all-null array returns empty array', () => {
    expect(filterFiles([null, null, undefined])).toEqual([]);
  });

  it('MIME prefix filter still works after null-safety fix', () => {
    const files = [
      null,
      new File(['x'], 'photo.jpg', { type: 'image/jpeg' }),
      new File(['x'], 'doc.pdf', { type: 'application/pdf' }),
      undefined,
    ];
    const images = filterFiles(files, ['image/']);
    expect(images).toHaveLength(1);
    expect(images[0].name).toBe('photo.jpg');
  });

  it('file with empty type is kept (not filtered out by null check)', () => {
    const f = new File(['x'], 'photo.heic', { type: '' });
    // With accept=['image/'], a blank-type file should be excluded by prefix
    // (can't match) but should NOT crash.
    expect(() => filterFiles([f], ['image/'])).not.toThrow();
  });

  it('file with undefined .type property does not crash', () => {
    const f = new File(['x'], 'photo.jpg', { type: 'image/jpeg' });
    Object.defineProperty(f, 'type', { get: () => undefined });
    expect(() => filterFiles([f as File], ['image/'])).not.toThrow();
  });
});

// ── Pipeline escape hatch ─────────────────────────────────────────────────

describe('pipeline escape hatch — status transition (#786)', () => {
  type Status = PipelineState['status'];
  const state = (status: Status) => ({ status }) as PipelineState;

  it('marks processing pipeline as failed', () => {
    const s = state('processing');
    expect(skipPipeline(s)).toBe(true);
    expect(s.status).toBe('failed');
  });

  it.each(['failed', 'done', 'idle'] as Status[])('leaves a %s pipeline as it is', (status) => {
    const s = state(status);
    expect(skipPipeline(s)).toBe(false);
    expect(s.status).toBe(status);
  });

  it('a skipped pipeline is not resumed on the next load', () => {
    const s = state('processing');
    expect(pipelineCanResume(s.status)).toBe(true);
    skipPipeline(s);
    expect(pipelineCanResume(s.status)).toBe(false);
    expect(pipelineCanResume('done')).toBe(false);
    expect(pipelineCanResume('idle')).toBe(true);
  });
});
