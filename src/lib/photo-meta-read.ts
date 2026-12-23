/**
 * Reads a photo's date and place (src/lib/photo-meta.ts). exifr loads on
 * the first photo only, from the precached chunk, so it works offline; it
 * reads JPEG, HEIC/HEIF, PNG and WebP. Raw values (reviveValues: false) so
 * a date keeps its own offset. Nothing read is logged.
 */
import { photoMetaFromExif, type PhotoMeta } from './photo-meta';

export async function readPhotoMeta(file: Blob | ArrayBuffer, now: number = Date.now()): Promise<PhotoMeta> {
  try {
    const { parse } = await import('exifr');
    const exif = await parse(file, { gps: true, tiff: true, exif: true, reviveValues: false }) as Record<string, unknown> | undefined;
    return photoMetaFromExif(exif, now);
  } catch {
    return { takenAt: null, place: null };
  }
}
