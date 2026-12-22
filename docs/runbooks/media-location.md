# Camera position in published files

A photo or video can carry the place it was taken: the EXIF GPS block, GPS
fields in XMP or in PNG text, the MP4/MOV location atoms, and a GPS track
recorded alongside the video (GoPro `gpmd`, DJI `djmd`/`dbgi`, `camm`). The
observation's own point is read from the file first and then follows the
observation's privacy setting. The published file must not say more, so
the position is removed from the file before it leaves the device.

## What happens to each file

| Path | What is sent |
|---|---|
| PWA, photo the browser can re-encode | A resized JPEG drawn on a canvas: no metadata at all. |
| PWA, original (HEIC, video, or a photo the canvas could not read) | The original with its position blanked in place (`src/lib/media-location.ts`). |
| CLI (`rastrum-import`) | The original with its position blanked (`cli/src/media-location.ts`, an identical copy). Files on the card are not changed. |
| Chat and the cloud identify step | The same blanking before the photo goes to the model. |

A GPS track's samples sit in `mdat` with the picture and sound. The track
is found by its sample entry type in `stsd`; its samples are found from
`stsc`, `stsz` and `stco`/`co64` and set to zero. No offset is rewritten.

Blanking edits the bytes in place: same length, no re-encoding, so the
picture and the recording are byte for byte the same (unit test) and
decode to the same pixels (`tests/e2e/media-location-decode.spec.ts`).
Dates, camera model and orientation stay.

## Refused files

If a file still claims a position after blanking, it is not uploaded:
a GPS block that cannot be read, a position nested in XMP, compressed PNG
text that holds a position (ImageMagick's compressed "Raw profile" chunks
are inflated and read; one without a position passes), or a movie
location written in a form the helper does not read, or a movie box too
large to read that is not a known container or index. A GPS track is
refused when its tables cannot be followed: a table shorter than its
count, chunks that do not add up to the sample count, a sample outside
`mdat`, a compact `stz2` size table, a fragmented recording (`moof`
describes those samples), or more than 64 MB of GPS samples. The rest of the
observation syncs; the PWA says why in EN/ES (`observe.media_rejected_location`)
and the file stays on the device. The cloud identify step and chat do not
send such a photo either (`observe.identify_location_unclearable`). The
CLI logs `FAIL … (location data that cannot be removed; not uploaded …)`.

## Checking what is already served

Read-only, counts only (no URL, id or position is printed):

```bash
PUBLIC_SUPABASE_URL=https://reppvlqejgoqvitturxp.supabase.co \
SUPABASE_KEY=<publishable key, or the service role key for every row> \
npx --yes tsx scripts/media-location-sample.ts --limit 1000
```

It reports, per format, how many sampled files still carry a position and
how many carry one that could not be removed. Stored files are never
rewritten by it.

## Not covered

Files uploaded through `/api/upload-url` by clients other than the CLI (it takes
bytes as sent) are not blanked on the way in; the sampling script is how
to find them.
