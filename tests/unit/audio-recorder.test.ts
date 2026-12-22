import { describe, it, expect } from 'vitest';
import { AUDIO_MIME_PREFERENCE, pickAudioMime, recordingFileName, recordingType } from '../../src/lib/audio-recorder';
import { isRefusal } from '../../src/lib/dropzone-audio';

describe('audio recorder MIME choice (ported from the classic form)', () => {
  it('takes the first supported type in preference order', () => {
    expect(pickAudioMime(() => true)).toBe('audio/webm;codecs=opus');
    expect(pickAudioMime((m) => m === 'audio/ogg;codecs=opus' || m === 'audio/mp4')).toBe('audio/ogg;codecs=opus');
  });

  it('falls back to audio/mp4 for iOS Safari, which records nothing else', () => {
    expect(pickAudioMime((m) => m === 'audio/mp4')).toBe('audio/mp4');
    expect(AUDIO_MIME_PREFERENCE).toContain('audio/mp4');
  });

  it("returns '' when nothing is supported, or when the check throws, so the browser chooses", () => {
    expect(pickAudioMime(() => false)).toBe('');
    expect(pickAudioMime(() => { throw new Error('no'); })).toBe('');
  });

  it('never saves a recording without an audio type (an empty type would upload as a photo)', () => {
    expect(recordingType('', '')).toBe('audio/webm');
    expect(recordingType('', 'audio/mp4')).toBe('audio/mp4');
    expect(recordingType('audio/mp4;codecs=mp4a.40.2', 'audio/webm')).toBe('audio/mp4;codecs=mp4a.40.2');
    expect(recordingType('video/webm', '')).toBe('audio/webm');
  });

  it('names the file with the extension of its type', () => {
    const at = new Date('2026-12-22T10:20:30.400Z');
    expect(recordingFileName('audio/webm;codecs=opus', at)).toBe('recording-2026-12-22T10-20-30-400Z.webm');
    expect(recordingFileName('audio/mp4', at)).toMatch(/\.m4a$/);
    expect(recordingFileName('audio/ogg;codecs=opus', at)).toMatch(/\.ogg$/);
  });
});

describe('which failures count as a refusal', () => {
  it('only NotAllowedError and SecurityError', () => {
    expect(isRefusal(new DOMException('x', 'NotAllowedError'))).toBe(true);
    expect(isRefusal(new DOMException('x', 'SecurityError'))).toBe(true);
    expect(isRefusal(new DOMException('x', 'NotFoundError'))).toBe(false);
    expect(isRefusal(new DOMException('x', 'NotReadableError'))).toBe(false);
    expect(isRefusal(new Error('boom'))).toBe(false);
    expect(isRefusal(null)).toBe(false);
  });
});
