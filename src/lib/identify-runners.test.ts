import { describe, it, expect, vi, beforeEach } from 'vitest';

const invoke = vi.fn();
vi.mock('./supabase', () => ({ getSupabase: () => ({ functions: { invoke } }) }));
vi.mock('./byo-keys', () => ({ getKey: () => undefined }));

import { makePlantNetRunner } from './identify-runners';

const signal = new AbortController().signal;
const photo = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'x.jpg', { type: 'image/jpeg' });

beforeEach(() => {
  invoke.mockReset();
  vi.stubGlobal('createImageBitmap', async () => ({ width: 4, height: 4, close() {} }));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {}, fillRect() {} } as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,AA==');
});

const found = { scientific_name: 'Psidium guajava', common_name_es: 'guayaba', common_name_en: null, confidence: 0.96, source: 'plantnet' };

describe('makePlantNetRunner', () => {
  it('returns the common name in the reader\'s language, and none when there is none', async () => {
    invoke.mockResolvedValue({ data: found, error: null });
    expect((await makePlantNetRunner('es')(photo, signal))?.common_name).toBe('guayaba');
    expect((await makePlantNetRunner('en')(photo, signal))?.common_name).toBeNull();
  });

  it('uses the localized text when PlantNet has no answer, and the server hint otherwise', async () => {
    invoke.mockResolvedValue({ data: { error: 'plantnet_no_result', hint: 'English hint' }, error: null });
    await expect(makePlantNetRunner('es', { noMatch: 'Sin coincidencias' })(photo, signal)).rejects.toThrow('Sin coincidencias');
    await expect(makePlantNetRunner('es')(photo, signal)).rejects.toThrow('English hint');
  });
});
