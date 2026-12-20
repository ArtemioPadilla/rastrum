# Auditoría de autonomía — 2026-12-19

> **Pregunta:** ¿puede Rastrum seguir funcionando, mejorando y creciendo con
> poco mantenimiento? Ejes: *self-healing*, *self-improvement* y *reach*
> automático.
>
> **Alcance:** complementa, sin repetirla, la auditoría de sitio y código del
> 2026-06-09 (PR #1220, `docs/site-and-code-audit-2026-06-09.md`), cuyos
> hallazgos siguen vigentes. Aquí se mira el sistema como organismo: qué pasa
> cuando nadie lo vigila.
>
> **Método:** sondas en vivo a rastrum.org, a la API pública de Supabase (con
> la *publishable key* del bundle) y a la API de GitHub; lectura del código en
> `main` @ `ed5ca2e`; tres revisiones paralelas (operación, ciclos de mejora,
> alcance). **[V]** = verificado; **[I]** = inferido.

---

## 0. Resumen ejecutivo

**Diagnóstico.** Rastrum está bien construido, pero **su operación asume a un
mantenedor que mira todos los días**. El último commit a `main` es del
2026-05-29. Desde entonces el sistema se fue apagando por partes y no avisó de
ninguna:

1. **Se apagó la vigilancia.** El 2026-08-17, GitHub deshabilitó 8 workflows
   programados por 60 días sin commits [V]. El smoke nocturno duplicado ya
   fallaba todas las noches desde antes y `db-advisor-smoke` fallaba cada
   lunes, sin que nadie actuara [V].
2. **Se bloqueó el merge.** `CodeQL`/`Analyze` (de `codeql.yml`) y `audit` (de
   `lhci.yml`) son *checks requeridos*, y ambos workflows tienen `schedule:`,
   así que también se deshabilitaron [V]. Hoy **ningún PR nuevo puede ponerse
   verde**, ni siquiera los de Dependabot o un agente.
3. **Se atascó el plan.** Los cinco PRs de la Fase 1 de junio, entre ellos dos
   P0 de seguridad e integridad de datos (#1219, #1217), están **verdes y
   mergeables desde el 2026-06-12** [V].
4. **Se rompieron crons y nadie se enteró.** `retry-unidentified` y
   `gc-orphan-media` reciben 403 en cada corrida porque mandan el header
   equivocado [V], pero pg_cron los reporta como "succeeded" porque
   `net.http_post` es asíncrono. Con `gc-orphan-media` roto, **las fotos que
   los usuarios borraron siguen servidas públicamente** en media.rastrum.org.
5. **El producto está dormido.** Hay 62 observaciones públicas y 12 usuarios.
   La última observación es del 2026-08-20 y no hay ninguna desde septiembre
   [V]. El sitio público no se redespliega desde mayo [V].

**Tesis.** Hay tres ciclos que deben cerrarse **en este orden**: *mantenerse
vivo* → *mejorar solo* → *crecer solo*. Automatizar alcance ahora sería
prematuro: hoy el link para compartir una observación muestra HTML crudo, y el
smoke que lo habría detectado está apagado.

**Hecho en esta rama (Fase 0, §5).** Keepalive de workflows, alertas
convertidas en issues que se cierran solas, heartbeat de pg_cron/pg_net,
Dependabot con auto-merge acotado, separación de schedules y checks
requeridos, deploy semanal, el arreglo de `retry-unidentified` y dos
*ratchets* que impiden que vuelvan los dos modos de falla que causaron todo
lo anterior.

---

## 1. Estado verificado (2026-12-19)

| Señal | Valor | Fuente |
|---|---|---|
| Último commit en `main` | 2026-05-29 (`ed5ca2e`) | git [V] |
| Último deploy del sitio | 2026-05-29: el `build-sha` del HTML es `ed5ca2e` | rastrum.org [V] |
| Workflows `disabled_inactivity` | 8: CodeQL, Lighthouse CI, Nightly Smoke Test, Smoke Test – Nightly, db-advisor-smoke, enrich-taxa, vision-providers-smoke, admin-observability-dryrun | API Actions [V] |
| Checks requeridos que hoy no pueden reportar | `audit`, `CodeQL`, `Analyze (javascript-typescript)` | branch protection [V] |
| PRs listos sin mergear | #1215–#1219 (todos los checks en verde, `mergeable_state=clean`), más #1220 (doc) | API PRs [V] |
| Observaciones públicas / usuarios | 62 / 12 | PostgREST anon [V] |
| Observaciones por mes | abr 4 · may 37 · jun 19 · jul 1 · ago 1 · sep–dic 0 | PostgREST anon [V] |
| Taxones / lugares | 14 / 23 (solo 1 viene de WDPA). Los 14 taxones tienen vacíos los nombres comunes y la descripción | revisión de alcance [V] |
| Sitemap | 253 URLs: 150 son privadas o noindex, 0 llevan `lastmod`, 0 son de especie, lugar u observación | sitemap en vivo [V] |
| Share-card de observación | se sirve como `content-type: text/plain` + `nosniff` (Supabase reescribe el HTML de las EF) | curl [V] |
| Triage automático | "Could not auto-classify" en los últimos 3 issues | API issues [V] |
| Dominio `rastrum.org` | expira el 2027-04-26 (RDAP); no se pudo ver si tiene auto-renovación | RDAP [V] |
| Repo en GitHub | 1 estrella, 0 forks, sin *topics* ni *homepage* | API repo [V] |
| Coordenadas precisas de especies sensibles (C1 de junio) | hoy 0 filas sensibles visibles para anon. El agujero es **latente**: se abre con la primera especie NOM-059 | PostgREST anon, sin imprimir coordenadas [V] |

---

## 2. Self-healing: mantenerse vivo sin que nadie mire

### 2.1 Causa raíz

El sistema tiene dos relojes y ninguno vigila al otro:

- **GitHub Actions** (smokes, scans, enriquecimiento, deploys). Es frágil:
  GitHub deshabilita los schedules tras 60 días sin commits, y un fallo sin
  alerta es solo una X roja que nadie mira.
- **pg_cron en Supabase** (~30 jobs). Es durable, porque nunca se deshabilita
  solo, pero es **ciego**: llama a las Edge Functions con `net.http_post`
  asíncrono, así que un 401/403/500 nunca convierte el job en "failed". La
  respuesta queda en `net._http_response`, que pg_net purga a las ~6 h.

La documentación además promete alertas que no existen.
`docs/runbooks/ci-smoke-checks.md` decía que el smoke nocturno abre issues
automáticamente y corre el smoke de assets; `nightly-smoke.yml` no hace
ninguna de las dos cosas [V]. `docs/qa-policy.md` menciona un `pr-audit.yml`
inexistente y llama "informativos" a e2e y lhci, que son requeridos [V].

### 2.2 Hallazgos

**P0**

| # | Hallazgo | Evidencia | Estado |
|---|---|---|---|
| S1 | Los checks requeridos `audit`, `CodeQL` y `Analyze` viven en workflows con `schedule:`. Al deshabilitarse, ningún PR nuevo puede mergearse sin override de admin | `lhci.yml:19`, `codeql.yml:8`, branch protection [V] | **Arreglado en esta rama**: schedules movidos a `scheduled-scans.yml` (vía `workflow_call`) + ratchet `required-checks-unscheduled.test.ts`. Antes de mergear cualquier cosa hay que re-habilitar a mano `codeql.yml` y `lhci.yml` (§6) |
| S2 | 8 schedules muertos desde agosto, sin aviso | API Actions [V] | **Arreglado**: `keepalive.yml` (días 1 y 15 de cada mes) + `ops-alert.yml` |
| S3 | `retry-unidentified`: el cron no manda `X-Cron-Secret` y la EF exige `requireCronSecret` → 403 cada 30 min desde mayo. El reintento para usuarios dormidos y el paso a `abandoned` tras 30 días nunca ocurrieron | `cron-schedules.sql:369-374`, `retry-unidentified/index.ts:34` [V] | **Arreglado** + ratchet `cron-secret-headers.test.ts` |
| S4 | `gc-orphan-media`: el cron manda `Authorization: Bearer` y la EF valida `X-Cron-Secret` → 403. Los borrados suaves de fotos no llegan a R2: **las fotos borradas siguen públicas** y los huérfanos se acumulan contra el free tier | `cron-schedules.sql:346-357`, `gc-orphan-media/index.ts:207` [V] | **Pendiente de decisión** (§6): la primera corrida real borra blobs de forma irreversible. Hay que correrla antes con `GC_DRY_RUN=true`. Está en el allowlist del ratchet con su justificación |
| S5 | Fallos de cron → EF invisibles (pg_net asíncrono) | `cron-schedules.sql` [V] | **Arreglado**: `ops-heartbeat.yml` revisa cada 6 h `cron.job_run_details`, `net._http_response`, ráfagas en `function_errors` y jobs diarios sin correr en 26 h. Probado contra tablas stub en Postgres 16 |

**P1**

| # | Hallazgo | Evidencia | Arreglo propuesto |
|---|---|---|---|
| S6 | La telemetría de sync del cliente está muerta: `sendBeacon` sin auth hacia `sync-error`, pero la EF exige JWT → 401 | `sync.ts:738-750`, `deploy-functions.yml:245` (`OTHER_NO_JWT`) [V] | Agregar `sync-error` a `OTHER_NO_JWT` y `verify_jwt=false` (ya limita por IP). Va después de #1215, que toca el mismo archivo |
| S7 | Los dos monitores que "fallaban" estaban rotos desde el día uno: `smoke-nightly.yml` corre `tests/smoke/` con `testDir: tests/e2e` ("No tests found"); `db-advisor-smoke` usa un secret probablemente vacío y un endpoint `/advisors/lint` dudoso | anotaciones de los check runs [V]; endpoint [I] | #1215 borra el smoke duplicado. Para el advisor: hardcodear el ref y llamar `/advisors/security` + `/advisors/performance` |
| S8 | Trabajo programado que no existe: `recompute-taxa-cache` (el schema dice "nightly 03:00"), `weekly-expert-lottery` y `sync-gbif-regional-baseline` (comentados) | `schema.sql:11916, 12765, 12839` [V] | Pasarlos a `cron-schedules.sql` con el patrón `X-Cron-Secret`. El ratchet S3 los cubre automáticamente |
| S9 | Bomba de tiempo: `wdpa-import.yml` corre el **1 de enero de 2027** con `WDPA_May2026_Public_shp.zip` hardcodeado, que **ya devuelve 404** | `scripts/import-wdpa.ts:43`, curl [V] | Resolver el nombre vigente en runtime. Mientras tanto `ops-alert` lo vigila, así que el fallo al menos llega como issue |
| S10 | Modelos de IA hardcodeados (`claude-haiku-4-5`, `gemini-1.5-*`/`2.0-*` en `VALID_MODELS`). Cuando un modelo se retire, la ID en la nube cae en silencio a solo PlantNet | `identify/index.ts:175,298,623`, `_shared/vision-provider.ts:104-145` [V] | Modelo en env o `app_feature_flags`. `vision-providers-smoke` revive con keepalive, pero hoy solo valida credenciales (§3) |
| S11 | La cuota de PlantNet es drenable (la key va en el bundle) y su alerta depende de un webhook opcional. Nadie mide la cuota de Resend (100/día) contra el fan-out del digest semanal | `rotate-secret.md:21`, `plantnet-monitor/index.ts:97-103` [V] | Enviar la alerta de cuota a `function_errors` (el heartbeat ya la recoge) y mover la key a la EF |
| S12 | Supabase puede dejar de servir EFs aunque el dashboard las marque ACTIVE (incidente documentado) | `ef-serving-layer-recovery.md` [V]; hoy todas responden [V] | Agregar al heartbeat un `OPTIONS` a cada EF: un 404 hace fallar el job → issue |

**P2**

- **S13** `cron.job_run_details` crece sin poda (~1.2k filas/día [I]) y
  `vertex_token_expiry_monitor` sigue programado aunque #155 ya lo volvió
  innecesario. Arreglo: un `DELETE` diario de filas con más de 14 días y
  `unschedule` del monitor.
- **S14** Toolchain que deriva. `supabase/setup-cli@latest` hace que los
  deploys no sean reproducibles. CI corre Deno 1.x mientras el runtime hospedado
  es Deno 2. Hay seis handlers con `supabase-js@2` flotante y el resto con
  `@2.39.7`. Node 22 llega a EOL el 2027-04-30. Dependabot (ya agregado) cubre
  npm y Actions, pero no las URLs de Deno.
- **S15** El dominio expira el 2027-04-26. Confirmar la auto-renovación y
  agregar una comprobación mensual vía RDAP (falla cuando quedan menos de 60
  días).
- **S16** El service worker se recupera solo en el siguiente deploy
  (network-first para HTML, cache por versión), pero no tiene un *kill switch*
  remoto. Es aceptable mientras el deploy semanal exista.

### 2.3 Diseño objetivo: dos relojes que se vigilan entre sí

```
GitHub Actions                              Supabase pg_cron
──────────────                              ────────────────
keepalive (1 y 15) ──re-habilita──► todos los schedules
ops-heartbeat (6 h) ──lee──────────► cron.job_run_details, net._http_response,
       │                             function_errors
       ▼
ops-alert ──► issue `ops-alert: <workflow>` (uno por workflow; se cierra solo)
   ▲   │
   │   └── reconcilia cada 6 h (por si el evento nunca llegó)
   └── cualquier schedule o deploy en main que falle
       (los de solo lectura: un reintento antes de abrir el issue)

ops-heartbeat (6 h) ──compara──► build-sha de rastrum.org vs main

Siguiente: Worker de Cloudflare (cron) ──workflow_dispatch──► allowlist fija
           (el reloj externo revive al de GitHub; ver §8)
```

El último eslabón necesita un token *fine-grained* (`actions:write` solo
sobre este repo). La versión de Watchboard lo guarda como secreto de un
Worker de Cloudflare, no en la base de datos, y ninguna ruta HTTP puede
disparar nada: es mejor que la idea original de guardarlo en Vault para
pg_cron. Sigue siendo una decisión de seguridad del dueño, así que no está
en esta rama.

---

## 3. Self-improvement: ciclos de retroalimentación

| Ciclo | Estado | Evidencia | Qué falta |
|---|---|---|---|
| Precisión de la ID con IA (consenso → proveedores) | **Abierto** | `recompute_consensus` nunca compara la ID de máquina con la ganadora research-grade. Umbrales y techos son constantes puestas a mano (`cascade.ts:24`, `confidence-ceiling.ts`). La predicción del corredor más lento de la carrera se descarta (`identify/index.ts:381-407`) [V] | Vista de acuerdo (máquina vs. RG) por fuente × reino × banda de confianza; snapshot semanal; calibración y ruteo basados en datos |
| IDs on-device persistidas | **Roto** | `identifications_source_check` no incluye `webllm_phi35_vision`, `onnx_gemma4_vision` ni `speciesnet_distilled`, así que el insert falla y `sync.ts` solo emite `console.warn`. El techo usa la clave `speciesnet` en vez de `speciesnet_distilled`, así que ese plugin queda **sin techo** (`ceilingForSource` → 1) [V] | Ampliar el CHECK, corregir la clave y agregar un test de paridad registro ↔ CHECK ↔ techos ↔ source-trust. Toca el firewall R2: revisar con cuidado |
| Golden-set eval | **Ausente** | `vision-providers-smoke` solo llama a `validateCredential` y pasa si no hay secrets [V]. `tests/fixtures/` solo tiene `tiny.png` [V] | Eval mensual: top-1/top-5, latencia y costo por proveedor sobre un set CC0/CC-BY de observaciones RG; alerta cuando haya regresión |
| Analítica de producto | **Parcial** | PostHog vivo en prod [V]. El runbook del funnel depende de una EF `onboarding-events` que no existe; los pasos 3/6/7 nunca se disparan [V]. Nadie recibe un reporte [V] | Construir la EF (o calcular en SQL) y un email semanal al mantenedor |
| Errores → issues | **Abierto** → **parcialmente cerrado en esta rama** | `function_errors` solo lo escriben el dispatcher admin e `identify` [V] | Hecho: heartbeat + ops-alert. Falta: que las EFs no-admin reporten a `function_errors` |
| Issue → triage → PR de agente | **Roto** | `triage.yml` falla en todos los issues; probablemente porque `2>/dev/null` oculta el error de `gh models` (`triage.yml:66`) [I]. Nunca se ha etiquetado un issue `auto-fix-candidate` [V] | Arreglar triage (`actions/ai-inference` o mostrar el error). Etiquetar los `ops-alert` como candidatos y asignar el agente al issue (necesita PAT/App) → PR → CI requerida → merge humano |
| Ratchets de calidad | **Aplicados, pero estáticos** | Coverage floor 47 (se sube a mano), size-limit, contraste, consenso congelado [V]. LHCI solo falla por a11y < 0.85 (antes 0.95); perf, LCP y CLS solo advierten [V]. El allowlist de RLS (184 entradas) solo se vacía a mano [V] | Un job post-merge que abra un PR subiendo el piso cuando el valor actual lo supere con margen |
| Roadmap | **Manual, desfasado** | `progress.json` dice `updated: 2026-05-12` aunque se siguió mergeando hasta #1214 [V] | Al mergear: `Closes #N` → PR que marque la subtarea en `tasks.json`; test de frescura |
| Calidad de datos | **Mayormente cerrado** | `enrich-taxon` corre inline en `identify` [V]; conservación (mensual) y rangos (semanal) por pg_cron [V]. El outlier de rango es solo un aviso en cliente y nunca se guarda (`outlier-alert.ts:96`) [V]. No hay detección de duplicados ni moderación automática [V] | Guardar el outlier y usarlo en el ruteo de la cola (columna agregada al final de `validation_queue`); hash perceptual en `media_files` |

**Prioridades de mejora continua**

1. **P0: paridad de fuentes de ID** (fila 2). Sin ella no hay datos para
   ningún otro ciclo de IA.
2. **P1: vista `ai_accuracy` + snapshot semanal.** Sin tocar
   `recompute_consensus`, que `consensus-untouched.test.ts` congela. Es la
   base para calibrar techos y rutear por reino con datos en vez de
   constantes.
3. **P1: golden-set mensual + modelo configurable.** Convierte el retiro de
   un modelo (S10) en un issue en lugar de una degradación silenciosa.
4. **P1: email semanal al mantenedor.** Extender
   `compute_admin_health_digest` (hoy solo visible en consola) con
   `_shared/email.ts`: errores, salud de crons, precisión de la IA, funnel y
   crecimiento.
5. **P2: pisos que suben solos** y sincronización del roadmap.

---

## 4. Reach automático

### 4.1 Contexto que cambia el plan

Con 62 observaciones y 14 taxa, las páginas generadas solo con datos propios
no pasarían de unas 100. **El alcance orgánico necesita un catálogo semilla
de datos abiertos**, como GBIF, para que cada especie de la región tenga una
página aunque nadie en Rastrum la haya observado aún. Esa página invita a
registrar la primera observación.

### 4.2 Hallazgos

**P0**

| # | Hallazgo | Evidencia | Arreglo (sin esfuerzo recurrente) |
|---|---|---|---|
| R1 | **El ciclo de compartir está roto.** El botón comparte la URL de la EF `share-card`, que Supabase sirve como `text/plain` + `nosniff`: el humano ve HTML crudo y el meta-refresh nunca dispara. La imagen del card es SVG, que Facebook, WhatsApp, X y LinkedIn no renderizan [I]. "Compartir Wrapped" apunta a una página que exige sesión, justo en diciembre | `share/obs/index.astro:174-177`, `share-card/index.ts:132,181`, `profile/wrapped/index.astro:232`, curl [V] | Cloudflare Worker gratuito en `o.rastrum.org/<id>`: HTML con OG para scrapers y 302 a `/share/obs/?id=` para humanos; PNG (resvg-wasm o renderizado al sincronizar, cacheado en R2); Wrapped público como PNG; `?ref=` en todo link compartido (PostHog ya está vivo) |
| R2 | **No hay páginas de entidad indexables.** Especie, lugar y observación se renderizan en cliente desde `?slug=`/`?id=`. El canonical de cualquier observación es `/share/obs/`. El JSON-LD solo cubre Organization/WebSite/Breadcrumb | `ExploreSpeciesView.astro:334`, `BaseLayout.astro:65`, `StructuredData.astro:14-42` [V] | `getStaticPaths` para `/{en,es}/species/<slug>/`, `/places/<slug>/` y `/o/<id>/`, con JSON-LD Taxon/Place y OG PNG del pipeline existente (`generate-og.ts`). El build ya puede leer Supabase (`fetch-about-stats.ts` lo hace) [V]. `noindex` mientras una página no tenga nombre común o descripción (evita *thin content*) |
| R3 | **El catálogo semilla no existe y el enriquecimiento no llena lo que importa para SEO**: los 14 taxones tienen `gbif_taxon_key`, `common_name_*` y `description_*` vacíos. `regional_taxa_baseline` tiene 0 filas y su clave (`region_code, kingdom`) no admite listas de especies | revisión de alcance [V] | Extender `enrich-taxon` (usageKey, vernáculos es/en/pt, resumen de Wikipedia con atribución CC BY-SA); sembrar `taxa` desde el facet de especies de GBIF para MX y los otros 9 países que ya lista el baseline. Son **decenas de miles de páginas "Especie X en México"** [I]: la palanca de SEO más grande |
| R4 | El sitio no cambia entre deploys y solo se despliega en push: los buscadores no ven contenido fresco | `deploy.yml` [V] | **Hecho**: rebuild semanal. Con R2/R3, cada rebuild publica especies nuevas y `lastmod` real |

**P1**

| # | Hallazgo | Evidencia | Arreglo |
|---|---|---|---|
| R5 | El sitemap está contaminado: 150 de 253 URLs son consola, perfil, inbox, sign-in, share-target, `/u/` o stubs noindex; ninguna lleva `lastmod`. El único filtro es `/auth/callback` | `astro.config.mjs:19`, sitemap en vivo [V] | Extender el `filter`, agregar `lastmod`. Junio ya señaló además el hreflang roto en ~9 pares asimétricos (§2.3 de junio) |
| R6 | Publicar en GBIF es manual (`publish-to-ipt.sh`). `occurrenceID` es un UUID sin URI resoluble y no hay `dcterms:references`. El meta description de `/observe` dice que sincroniza con GBIF y CONABIO, y **no es cierto** | `docs/gbif-ipt.md`, `darwin-core.ts:103` [V] | pg_cron → `export-dwca` → ZIP estable en R2, registrado una vez en GBIF como endpoint DwC-A; GBIF re-rastrea solo [I]. Hacer `occurrenceID` una URI de rastrum.org **antes** de la primera publicación (cambiarla después rompe la identidad de los registros). Quitar la afirmación falsa ya |
| R7 | Los agentes de IA no pueden descubrir Rastrum: `/llms.txt`, `/openapi.json`, `/.well-known/*` y `/rss.xml` devuelven 404. El MCP server (`identify_species`) no está en ningún registro | curl [V] | Generar `llms.txt` + OpenAPI en build; publicar `server.json` en el MCP Registry oficial una vez |
| R8 | El repo es invisible en GitHub: sin *topics*, sin *homepage*, y la descripción en inglés no menciona LATAM ni PWA | API repo [V] | `gh api -X PATCH` con homepage + topics (`biodiversity`, `citizen-science`, `inaturalist-alternative`, `latin-america`, `pwa`, `gbif`, `darwin-core`, `mcp`) |

**P2**

- **R9 Play Store.** `tauri-android.yml` nunca ha corrido y solo sube al
  track interno; `assetlinks.json` da 404 [V]. Para una PWA existente, una
  **Trusted Web Activity** (Bubblewrap) es más simple que Tauri. Release
  automático mensual a producción; la cuenta de Play y el keystore son un
  paso humano único.
- **R10 pt-BR.** Es caro hoy: 3,438 claves, 576 ternarios
  `lang === 'es' ? …` fuera del JSON, 301 tipos `'en' | 'es'` y hreflang
  binario [V]. Recomendación: construir R2 con el idioma como parámetro desde
  el inicio. Así las páginas de especie en portugués salen casi gratis, porque
  GBIF tiene vernáculos en pt.
- **R11 Embeds y feeds.** Atom de observaciones y especies en build, y un
  iframe con la lista de especies de un lugar o proyecto. ONGs y ANPs lo
  incrustan y eso da backlinks.

---

## 5. Plan por fases

### Fase 0 — hecho en esta rama (`claude/magical-ramanujan-5x1c0z`)

| Archivo | Qué hace |
|---|---|
| `.github/workflows/keepalive.yml` | Días 1 y 15: `PUT …/enable` a todo workflow no deshabilitado a mano. Reinicia el contador de 60 días y revive lo ya deshabilitado, salvo `vision-providers-smoke` (llama APIs de pago: solo vuelve si lo habilitas tú) |
| `.github/workflows/ops-alert.yml` | Un fallo de un schedule o de un deploy en `main` abre un issue `ops-alert: <workflow>` (uno por workflow, con contador de fallos consecutivos); se cierra solo con el siguiente verde |
| `.github/workflows/ops-heartbeat.yml` | Cada 6 h: crons fallidos, respuestas pg_net no-2xx, ráfagas en `function_errors` y jobs diarios estancados. Si encuentra algo, falla y ops-alert abre el issue. Solo imprime nombres y conteos (los logs del repo son públicos) |
| `.github/workflows/scheduled-scans.yml` + `codeql.yml`/`lhci.yml` | Los schedules de CodeQL y LHCI salen de los workflows que producen checks requeridos (`workflow_call`) |
| `.github/dependabot.yml` + `dependabot-automerge.yml` | Un PR agrupado minor+patch por semana (npm) o por mes (`cli/`, Actions); auto-merge solo con todos los checks requeridos en verde; majors quedan para un humano |
| `.github/workflows/deploy.yml` | Rebuild semanal (miércoles). La guarda CalVer ahora detecta el clon superficial real, así que un mes sin commits ya no rompe el deploy |
| `docs/specs/infra/cron-schedules.sql` | `retry-unidentified` manda `X-Cron-Secret` (S3) |
| `tests/unit/cron-secret-headers.test.ts` | Ratchet: todo cron que llame a una EF con `requireCronSecret` manda el header. Verificado: falla si se revierte S3 |
| `tests/unit/required-checks-unscheduled.test.ts` | Ratchet: ningún workflow que produzca un check requerido tiene `schedule:`. Verificado: falla con el `lhci.yml` original |
| `docs/runbooks/ops-alerts.md` | Runbook y pasos únicos de configuración |
| `scripts/ops-alert.sh` + `tests/unit/ops-alert-script.test.ts` | La lógica de ops-alert sale a un script probado contra un `gh` falso. Agrega (de Watchboard, §8) un reintento único para workflows de solo lectura y una reconciliación cada 6 h. El test también falla si un nombre vigilado ya no existe |
| `.github/workflows/ops-heartbeat.yml` (job `deployed-site`) | Verifica el resultado y no el estado del job: rastrum.org debe servir `main`, o como mucho 8 días atrás. Probado en vivo en los tres caminos |
| `docs/silent-failure-patterns.md` | Catálogo de 14 fallas silenciosas verificadas, más 2 por confirmar, con su guarda o "ninguna todavía" |

Typecheck limpio; todos los tests unitarios en verde; `actionlint` limpio en
los workflows nuevos.

### Cómo leer el plan

- **Quién.** *Agente*: un PR que escribe una sesión de Claude, con commits
  atómicos y todos los checks requeridos en verde. *Tú*: un clic, un secreto
  o una decisión. *Tras tu OK*: el agente no empieza sin tu sí explícito,
  porque factura, publica, borra datos o cambia configuración (§8.3).
- **Listo cuando.** Es la evidencia de que funcionó, no "se mergeó". Sigue la
  regla de `docs/silent-failure-patterns.md`: verificar el resultado, no el
  exit code.

### Fase 1 — Desbloqueo (semana del 2026-12-21)

| # | Qué | Quién | Listo cuando |
|---|---|---|---|
| 1.1 | Re-habilitar CodeQL, Lighthouse CI, Nightly Smoke Test, db-advisor-smoke, Enrich taxa y Admin observability dry-run. No se tocan `vision-providers-smoke` (llama APIs de pago; ver 1.14) ni `Smoke Test – Nightly` (#1215 lo borra) | Agente | **Hecho el 2026-12-20** |
| 1.2 | PR de esta rama con auto-merge | Agente | **Abierto el 2026-12-20**; se mergea solo con los checks en verde |
| 1.3 | Mergear #1215–#1220. Probados juntos con esta rama: sin conflictos, typecheck limpio y 3062 tests unitarios en verde. #1219 cierra el hueco latente de coordenadas sensibles | Tú decides; el agente arma auto-merge | Los 6 cerrados; `main` en verde |
| 1.4 | Después del merge, disparar Keepalive una vez y revisar la primera reconciliación. La prueba en seco del 2026-12-20 sobre el historial real solo abriría `ops-alert: db-advisor-smoke` | Agente | Keepalive y Ops heartbeat en verde; issues `ops-alert` solo para fallas reales |
| 1.5 | **WDPA antes del 1 de enero (S9).** Resolver en runtime el nombre del release vigente; el hardcodeado ya da 404 y el workflow corre el 2027-01-01 | Agente | `WDPA Import` en verde, o un `workflow_dispatch` de prueba en verde |
| 1.6 | `gc-orphan-media` (S4): **las fotos borradas siguen públicas.** Primero un PR con header correcto y `GC_DRY_RUN=true`; tú lees el log; luego un PR que quita el flag y la entrada del allowlist | Agente tras tu OK; tú revisas el log (20 min) | Sin 403 en el heartbeat; las URLs de fotos borradas dan 404 |
| 1.7 | `sync-error` sin JWT (S6). Va después de #1215, que toca el mismo archivo | Agente tras tu OK | Un POST anónimo da 2xx y aparecen filas |
| 1.8 | Paridad de fuentes de ID: ampliar `identifications_source_check` (aditivo) y confirmar qué clave escribe SpeciesNet antes de tocar el techo de confianza | Agente; tú revisas (toca el firewall de consenso) | Un test recorre cada `source:` del cliente contra el CHECK |
| 1.9 | Triage: mostrar el error de `gh models` en vez de `2>/dev/null`, o pasar a `actions/ai-inference` | Agente | El siguiente issue recibe etiquetas |
| 1.10 | Quitar el claim falso "sincroniza con GBIF/CONABIO" (R6) | Agente | Meta description corregido en EN y ES |
| 1.11 | Topics y homepage del repo (R8) | Agente tras tu OK (configuración del repo) | Visibles en GitHub |
| 1.12 | Secrets de Dependabot: copiar los 4 `PUBLIC_*` | Tú (3 min) | El primer PR de Dependabot pasa y se mergea solo |
| 1.13 | Confirmar la auto-renovación de rastrum.org (vence el 2027-04-26) | Tú (2 min) | El registrador muestra auto-renew |
| 1.14 | Decidir si vuelve `vision-providers-smoke` (centavos por noche con llaves reales). Keepalive ya no lo revive solo | Tú | Habilitado a mano, o apagado a propósito |

### Fase 2 — Robustez y motor de crecimiento (enero 2027)

| # | Qué | Quién | Listo cuando |
|---|---|---|---|
| 2.1 | Lint de workflows (W7): `actionlint` y `zizmor` en `ci.yml`, acciones fijadas por SHA (Dependabot las mantiene) | Agente | Un workflow que no parsea hace fallar el PR |
| 2.2 | Trabajo programado faltante (S8): `recompute-taxa-cache`, lotería de expertos, baseline GBIF. Más un ratchet: toda EF cron-only tiene schedule | Agente | El heartbeat ve sus corridas en 2xx |
| 2.3 | Heartbeat más amplio: `OPTIONS` a cada EF (S12), poda de `cron.job_run_details` (S13), RDAP del dominio a 60 días (S15) | Agente | Cada chequeo probado contra un caso que falla |
| 2.4 | Reloj externo + share (W1 + R1): Worker en `og.rastrum.org` que sirve el HTML OG con `content-type` correcto y la imagen en PNG, y por cron dispara keepalive, reconcile y heartbeat | Agente escribe; tú creas un PAT *fine-grained* (Actions:write, solo este repo) como secreto del Worker, y el DNS (15 min) | `/health` muestra un despacho de menos de 30 min; un link compartido en WhatsApp muestra la tarjeta |
| 2.5 | Catálogo semilla GBIF y páginas estáticas de especie y lugar con JSON-LD (R2/R3); sitemap limpio con `lastmod` (R5) | Agente | Las páginas de especie están en el sitemap con `lastmod` y el rebuild semanal agrega nuevas |
| 2.6 | `llms.txt` y OpenAPI en build; MCP Registry (R7) | Agente; tú publicas en el registro | `/llms.txt` y `/openapi.json` dan 200 |
| 2.7 | Vista `ai_accuracy` y snapshot semanal (§3 P1), sin tocar `recompute_consensus` | Agente | La primera semana tiene precisión por proveedor y reino |
| 2.8 | `/metrics/` público: "sin datos", nunca 0 (W5) | Agente, tras decidir qué se publica | La página se actualiza en cada rebuild |

### Fase 3 — Autonomía completa (febrero–marzo 2027)

| # | Qué | Quién | Necesita |
|---|---|---|---|
| 3.1 | DwC-A automático a GBIF con `occurrenceID` resoluble (R6) | Agente; tú consigues el endorsement de publicador GBIF | Horas, una vez |
| 3.2 | Canario de credenciales y de entrega con `break_check` (W2) | Agente tras tu OK | Centavos al mes |
| 3.3 | Golden-set mensual y modelos configurables (S10) | Agente tras tu OK | Cuota de proveedores |
| 3.4 | Email semanal al mantenedor: salud, IA, funnel y crecimiento (§3 P1) | Agente | Cuota de Resend |
| 3.5 | Auto-revisión rotativa con retiro (W3) y retro semanal con postmortems (W4) | Agente tras tu OK | Cuota de Claude, con tope semanal fijo |
| 3.6 | Reparación por agente sobre issues `ops-alert` (W8): máximo 2 al día, nunca auto-merge | Agente tras tu OK | Cuota de Claude |
| 3.7 | Cola social en español primero (W6): juez, topes, UTM, nunca coordenadas sensibles | Agente tras tu OK; tú creas las cuentas | Cuentas en Bluesky y Mastodon |
| 3.8 | Pisos de calidad que suben solos y roadmap sincronizado | Agente | — |
| 3.9 | Toolchain fija (S14): `setup-cli` versionado, Deno 2 en CI, `supabase-js` uniforme, Node 24 antes del 2027-04-30 | Agente | — |
| 3.10 | Medir la cuota de PlantNet y la de Resend, con alerta (S11) | Agente | — |
| 3.11 | TWA en Play Store (R9) | Agente; tú pones la cuenta de Play y el keystore | Pago único de la cuenta |
| 3.12 | pt-BR sobre las páginas de entidad (R10); embeds y feeds (R11) | Agente | — |

### Reglas mientras se ejecuta

- Un PR por tema y commits atómicos. Nada se mergea con un check rojo, y
  solo Dependabot no-major se mergea sin que tú digas sí.
- Cada falla nueva que aparezca: una fila en
  `docs/silent-failure-patterns.md` y, si se puede, su guarda en el mismo PR.
- Próxima auditoría: 2027-01-19, contra los KPIs de §7.

---

## 6. Lo irreducible: qué necesita a una persona

| Acción | Frecuencia | Tiempo |
|---|---|---|
| Decir sí a #1215–#1220 (esta rama ya se mergea sola) | una vez | 1 min |
| Decidir si vuelve `vision-providers-smoke` (factura) | una vez | 1 min |
| Secrets de Dependabot (4 valores públicos) | una vez | 3 min |
| `gc-orphan-media` en dry-run → revisar → activar | una vez | 20 min |
| Confirmar auto-renovación de `rastrum.org` | una vez | 2 min |
| PAT *fine-grained* como secreto del Worker (2.4) | anual (rotación) | 5 min |
| Endorsement de publicador GBIF, cuenta de Play Console | una vez cada uno | horas |
| Leer los issues `ops-alert` y mergear majors de Dependabot | ~mensual | 15–30 min |

Todo lo demás debería ocurrir solo.

## 7. KPIs de autonomía (para la próxima auditoría)

- **MTTD** (tiempo hasta detectar una falla): hoy, infinito. Meta: ≤ 6 h.
- **Workflows programados activos**: hoy 1 de 9 (solo WDPA Import, cuya
  URL ya da 404). Meta: 100 % sin intervención.
- **PRs listos con más de 7 días sin mergear**: hoy 6. Meta: 0.
- **Páginas indexables con contenido propio**: hoy ~100 estáticas. Meta:
  ≥ 10k (especie × país).
- **Observaciones nuevas por semana**: hoy 0. Es la métrica que importa;
  todo lo demás existe para moverla.

---

## 8. Patrones replicables de Watchboard

La otra sesión del dueño ("Watchboard Plataforma review y auditoría",
repo `ArtemioPadilla/watchboard`) resolvió los mismos problemas en cuatro
capas: **detectar → reparar (con topes) → prevenir (un test por cada falla)
→ mejorar (retro semanal)**. Revisé su plan, `scripts/self-heal/watchdog.ts`,
`worker/handlers/dispatch.ts`, `credential-canary.yml`, `self-review.yml`,
`metrics-daily.yml`, la cola social y `docs/silent-failure-patterns.md`.

### 8.1 Qué se replicó en esta rama

| Patrón | En Watchboard | En Rastrum |
|---|---|---|
| Un reintento antes de alertar | El watchdog hace un `rerun-failed-jobs` si el error parece transitorio. Nunca lo hace en workflows que publican | `RERUN_SAFE` en `scripts/ops-alert.sh`: solo workflows de solo lectura, solo en el intento 1 y solo si no hay alerta abierta. Nunca deploys, `db-apply`, escrituras ni nada que se cobre |
| Dos relojes | El watchdog corre por evento y además cada hora | `ops-alert` reconcilia cada 6 h desde el último run de cada workflow vigilado |
| Verificar el artefacto, no el exit code | El job `delivery` del canario revisa el último scan, que haya un deploy después del último commit de datos y el tamaño del artifact | `deployed-site`: el `build-sha` que sirve rastrum.org contra `main` |
| Catálogo de fallas silenciosas | `docs/silent-failure-patterns.md`, 11 casos | `docs/silent-failure-patterns.md`, 13 casos propios verificados |
| Una alerta en cada run no es señal | Una alerta por caída, luego un digest | Un issue por workflow con contador; se cierra solo |
| La lógica de alertas se prueba sin actuar | `replay --from --to` sobre la historia real | El script corre contra un `gh` falso en vitest (los dos *mutantes* que probé fallan el test) |

### 8.2 Qué se recomienda (no implementado: necesita secretos, cuota o una decisión)

| # | Patrón | Cómo se vería en Rastrum | Por qué no está |
|---|---|---|---|
| W1 | **Reloj externo durable.** Worker cron `*/15` que dispara una allowlist fija con un PAT *fine-grained* `actions:write`. Ninguna ruta HTTP dispara nada; sin el secreto solo registra un aviso. `/health` muestra el último despacho y el canario lo vigila | Reusar `cloudflare-workers/og-card` (hoy es solo un `wrangler.toml` cuyo `src/index.ts` no existe). El mismo Worker sirve el HTML OG de R1 con el `content-type` correcto en `og.rastrum.org` y dispara keepalive, reconcile y heartbeat. Motivo en Watchboard: el 2026-12-06 GitHub solo corrió 3–4 de 96 slots de un cron | Necesita un PAT y el secreto en Cloudflare |
| W2 | **Canario de credenciales y de entrega**, diario, con un input `break_check` que rompe una pieza a propósito para probar que la alarma suena | Probar `SUPABASE_DB_URL`, el `CRON_SECRET` (una llamada a una EF cron debe dar 2xx, no 403), R2, PlantNet y la llave de Anthropic (`validateAnthropicKey()`, `max_tokens:1`). Entrega: último deploy, último `weekly-digest`, último `award-badges` | Las llamadas a proveedores de pago cuestan casi nada, pero cuentan como "algo que factura al operador" |
| W3 | **Auto-revisión rotativa con retiro.** Una dimensión por semana (`dimensions.json`), máximo 3 hallazgos, y un paso que cierra los hallazgos viejos que ya no aplican | Dimensiones: falla silenciosa, paridad EN/ES, contraste/a11y, cobertura RLS, SEO/reach, código muerto | Gasta cuota de Claude |
| W4 | **Retro semanal y digest al dueño.** Postmortems en `docs/incidents/`, actualizar el catálogo de fallas, hasta 3 PRs con números antes/después | Igual, con salida a un issue semanal: no hay canal privado como el Telegram de Watchboard | Gasta cuota; depende de W3 |
| W5 | **Métricas públicas donde `null` ≠ 0.** `metrics-daily.yml` escribe `public/_metrics/*.json`; si falta una credencial queda `null` con aviso, nunca 0 | Página `/metrics/`: observaciones por semana, usuarios activos, especies, MTTD y tráfico. Mostrar "sin datos" en vez de 0 | Fase 2 (2.8); requiere decidir qué se publica |
| W6 | **Cola social para reach.** Claude cura y un juez aprueba solo arriba de 0.85; topes por red, ventana anti-duplicados, UTM, una cuenta en español que prioriza LatAm, revisión semanal de engagement por tipo de post | "Observación de la semana", especie del día y Wrapped hacia Bluesky/Mastodon, en español primero. Solo observaciones CC-BY/CC0, nunca coordenadas de especies sensibles | Publica en público: necesita cuentas, topes y el OK del dueño. Nunca se reintenta sola |
| W7 | **Lint estático de workflows.** En Watchboard, un error de parseo paró `daily-video` 7.5 semanas sin un solo log | `actionlint` (y `zizmor`) en CI, y acciones fijadas por SHA. Un workflow solo programado que no parsea no genera ningún run, así que ni ops-alert ni la reconciliación lo ven | El siguiente paso más barato: sin secretos ni cuota |
| W8 | **Reparación por agente con topes.** Tras 3 fallas idénticas en 90 min o más, una sola sesión de Claude escribe un arreglo mínimo en un PR que nunca se mergea solo (máximo 2 por día; la misma falla no se reintenta en 7 días) | Sobre los issues `ops-alert` (3.6) | Gasta cuota; conviene después de W1–W3 |

### 8.3 Lo que el sistema nunca hace solo

Adaptado de la lista de límites de Watchboard. Vale para cualquier
automatización futura (agentes, Worker, crons):

- Mergear un PR. Única excepción: Dependabot no-major con todos los checks
  requeridos en verde, que esta rama ya arma.
- Tocar secretos, permisos, branch protection o la configuración de
  GitHub, Supabase o Cloudflare.
- Re-correr o re-disparar algo que despliega, escribe datos, manda
  email o push, o que se cobra: deploys, `db-apply`, `gc-orphan-media`,
  `vision-providers-smoke`, `weekly-digest`.
- Cambiar RLS, el modelo de llaves BYO o el firewall de consenso (R1–R3 de
  la tarjeta progresiva).
- Borrar datos: filas, blobs de R2, issues.
- Publicar en redes sin juez y sin topes, o subir topes de gasto (pools,
  cuotas, posts por día).

