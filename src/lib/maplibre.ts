// The only runtime entry point to maplibre-gl. v6 is ESM-only with no default
// export, and it locates its module worker via `new URL(name, import.meta.url)`
// built from a template string, which Vite cannot see — so the worker is never
// emitted and every map 404s on it. Importing the worker with `?url` makes Vite
// emit it, and setWorkerUrl points maplibre at the emitted file. Guarded by
// tests/unit/maplibre-imports.test.ts.
import { setWorkerUrl } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';

setWorkerUrl(workerUrl);

export * from 'maplibre-gl';
