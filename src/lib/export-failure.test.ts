import { describe, it, expect } from 'vitest';
import { ExportError, exportFailure, exportFailureForStatus } from './export-failure';

describe('exportFailure', () => {
  it('keeps the kind an ExportError carries', () => {
    expect(exportFailure(new ExportError('empty'), true)).toBe('empty');
    expect(exportFailure(new ExportError('sign_in'), true)).toBe('sign_in');
  });
  it('is offline when the browser is, or when fetch could not reach the server', () => {
    expect(exportFailure(new Error('boom'), false)).toBe('offline');
    expect(exportFailure(new TypeError('Failed to fetch'), true)).toBe('offline');
  });
  it('anything else is "other"', () => {
    expect(exportFailure({ code: '42501', message: 'permission denied' }, true)).toBe('other');
  });
  it('maps the function statuses', () => {
    expect(exportFailureForStatus(401)).toBe('sign_in');
    expect(exportFailureForStatus(400)).toBe('bad_filter');
    expect(exportFailureForStatus(500)).toBe('other');
  });
});
