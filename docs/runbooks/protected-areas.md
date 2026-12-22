# Protected areas (CONANP)

`public.places` holds Mexico's 232 federal protected areas with their official
outlines. An observation inside one is linked to it, at public precision.

## Source and terms

- Data: the "Áreas Naturales Protegidas" shapefile on
  [CONANP's download page](https://sig.conanp.gob.mx/shape).
- INEGI's [agreement 14/III/2022](https://www.snieg.mx/Documentos/IIN/Acuerdo_14_III_2022/1.acuerdo_jg_iin_anps_conanp.pdf)
  makes it national-interest information and tells CONANP to publish it as open
  data. The [open data guide](https://www.snieg.mx/Documentos/IIN/Acuerdo_14_III_2022/guia_impl_politica_da.pdf)
  filed with that agreement allows reuse and redistribution, and asks only that
  the source be cited. The credit is on the places list, on each area and on
  the comparison page: keep it wherever an outline is shown.
- Not used: Protected Planet (WDPA). Its [terms](https://www.protectedplanet.net/en/legal)
  forbid redistribution through web services, which our public API would be.

## Import

`.github/workflows/protected-areas-import.yml`, on the 2nd of each month and by
hand (a manual run is a dry run unless `dry_run` is unticked). It reads the link
from the page, loads the file in one transaction and prints counts.

- An area keeps its row, link (`slug`) and observations across editions. It is
  matched by CONANP's id, else by its full name.
- An area that is missing from a new edition stays, and the count says so.
- Nothing is loaded if the file has under 90% of the areas already loaded, an
  unknown category, a repeated id or a shape outside Mexico.
- A month with no new edition reports every area as unchanged.

Rules: `scripts/sql/import-conanp.sql`. Tests: `tests/sql/conanp-import.sql`
(in `db-validate`) and `tests/unit/conanp.test.ts`.

## When it fails

`ops-alert` opens an issue. The last line of the "Import" step says why:

| Message | What to do |
|---|---|
| `No shapefile link under …` | The page changed. Compare it with `tests/fixtures/conanp/` and update `scripts/lib/conanp.ts`. |
| `HTTP …` / timeout | The site is down. The next month's run tries again; nothing was changed. |
| `… not importing`, `known category`, `repeats an area id` | The file changed shape. Read it before relaxing a rule. |

Locally: `SUPABASE_DB_URL=… npx tsx scripts/import-conanp.ts --dry-run [--archive file.zip]`.
