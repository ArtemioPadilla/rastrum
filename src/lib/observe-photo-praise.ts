/**
 * Observe's photo praise (#733, ported from the classic form): the praise
 * key for a photo's EXIF camera settings, or null when there is no EXIF or
 * nothing worth saying. Loaded with the EXIF reader only when a photo
 * arrives.
 */
import { parse } from 'exifr';
import { pickPraise, type PraiseKey } from './photo-praise';

export async function praiseForPhoto(file: File): Promise<PraiseKey | null> {
  try {
    return pickPraise(await parse(file, { tiff: true, exif: true }) as Record<string, unknown> | undefined);
  } catch {
    return null;
  }
}
