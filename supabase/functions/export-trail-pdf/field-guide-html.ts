/**
 * The printable field guide export-trail-pdf returns. No imports, so vitest
 * and Deno both load the real code.
 */

export interface FieldGuideTrail {
  id: string;
  name: string;
  name_es?: string;
  total_species: number;
  total_observations: number;
  distance_km?: number | null;
  created_at: string;
}

export function escapeHtml(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export type FieldGuideWaypoint = { lat: number; lng: number; name?: string; obs_count?: number };

export function buildFieldGuideHtml(
  trail: FieldGuideTrail,
  waypoints: readonly FieldGuideWaypoint[],
  isEs: boolean,
): string {
  const displayName = isEs && trail.name_es ? trail.name_es : trail.name;
  const date = new Date(trail.created_at).toLocaleDateString(isEs ? 'es-MX' : 'en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  const waypointRows = waypoints.map((wp, i) => `
    <tr>
      <td>${i + 1}</td>
      <td>${escapeHtml(wp.name ?? `WP ${i + 1}`)}</td>
      <td class="mono">${Number(wp.lat).toFixed(5)}</td>
      <td class="mono">${Number(wp.lng).toFixed(5)}</td>
      <td>${wp.obs_count ?? 0}</td>
    </tr>
  `).join('');

  return `<!DOCTYPE html>
<html lang="${isEs ? 'es' : 'en'}">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>${escapeHtml(displayName)} — ${isEs ? 'Guía de Campo' : 'Field Guide'} | Rastrum</title>
  <style>
    /* ── Base ── */
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: 'Georgia', 'Times New Roman', serif;
      font-size: 11pt;
      line-height: 1.55;
      color: #1a1a1a;
      background: #fff;
      padding: 2cm 2.5cm;
      max-width: 21cm;
      margin: 0 auto;
    }
    h1 { font-size: 22pt; margin-bottom: 4pt; }
    h2 { font-size: 13pt; border-bottom: 1px solid #ccc; padding-bottom: 4pt; margin: 20pt 0 8pt; color: #1a3a1a; }
    p  { margin-bottom: 6pt; }

    /* ── Header ── */
    .field-guide-header {
      border: 2px solid #1a3a1a;
      border-radius: 4px;
      padding: 16pt 20pt;
      margin-bottom: 20pt;
    }
    .field-guide-header .subtitle {
      font-size: 9pt;
      color: #555;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      margin-bottom: 6pt;
    }
    .field-guide-header .meta {
      font-size: 9.5pt;
      color: #444;
      margin-top: 10pt;
    }

    /* ── Stats grid ── */
    .stats-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(100pt, 1fr));
      gap: 8pt;
      margin-bottom: 20pt;
    }
    .stat-box {
      border: 1px solid #ccc;
      border-radius: 4px;
      padding: 8pt;
      text-align: center;
    }
    .stat-box .value { font-size: 18pt; font-weight: bold; color: #1a5c1a; }
    .stat-box .label { font-size: 8.5pt; color: #666; text-transform: uppercase; letter-spacing: 0.04em; }

    /* ── Waypoints table ── */
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 9.5pt;
    }
    th {
      background: #1a3a1a;
      color: #fff;
      padding: 5pt 7pt;
      text-align: left;
      font-size: 8.5pt;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    td { padding: 5pt 7pt; border-bottom: 1px solid #e5e5e5; }
    tr:nth-child(even) td { background: #f8f8f4; }
    .mono { font-family: 'Courier New', monospace; font-size: 8.5pt; }

    /* ── Notes section ── */
    .notes-section {
      margin-top: 24pt;
    }
    .notes-lines .line {
      border-bottom: 1px dotted #bbb;
      height: 20pt;
      margin-bottom: 0;
    }

    /* ── Footer ── */
    .field-guide-footer {
      margin-top: 24pt;
      padding-top: 10pt;
      border-top: 1px solid #ccc;
      font-size: 8pt;
      color: #888;
      text-align: center;
    }

    /* ── Print overrides ── */
    @media print {
      body { padding: 1.5cm 2cm; }
      .no-print { display: none !important; }
      h2 { page-break-after: avoid; }
      table { page-break-inside: avoid; }
      .stat-box { break-inside: avoid; }
    }
  </style>
</head>
<body>

  <!-- Screen-only print button -->
  <div class="no-print" style="text-align:right; margin-bottom: 12pt;">
    <button
      onclick="window.print()"
      style="padding: 6pt 14pt; background: #1a5c1a; color: #fff; border: none; border-radius: 4px; font-size: 10pt; cursor: pointer;"
    >
      🖨️ ${isEs ? 'Imprimir / Guardar PDF' : 'Print / Save as PDF'}
    </button>
  </div>

  <!-- Header -->
  <div class="field-guide-header">
    <div class="subtitle">Rastrum · ${isEs ? 'Guía de Campo' : 'Field Guide'}</div>
    <h1>${escapeHtml(displayName)}</h1>
    <div class="meta">
      ${isEs ? 'Creado' : 'Created'}: ${date}
      ${trail.distance_km != null
        ? ` &nbsp;·&nbsp; ${Number(trail.distance_km).toFixed(1)} km`
        : ''}
    </div>
  </div>

  <!-- Stats -->
  <div class="stats-grid">
    <div class="stat-box">
      <div class="value">${trail.total_species}</div>
      <div class="label">${isEs ? 'Especies' : 'Species'}</div>
    </div>
    <div class="stat-box">
      <div class="value">${trail.total_observations}</div>
      <div class="label">${isEs ? 'Observaciones' : 'Observations'}</div>
    </div>
    <div class="stat-box">
      <div class="value">${waypoints.length}</div>
      <div class="label">${isEs ? 'Waypoints' : 'Waypoints'}</div>
    </div>
    ${trail.distance_km != null ? `
    <div class="stat-box">
      <div class="value">${Number(trail.distance_km).toFixed(1)}</div>
      <div class="label">km</div>
    </div>` : ''}
  </div>

  <!-- Waypoints -->
  ${waypoints.length > 0 ? `
  <h2>${isEs ? 'Waypoints del Sendero' : 'Trail Waypoints'}</h2>
  <table>
    <thead>
      <tr>
        <th>#</th>
        <th>${isEs ? 'Nombre' : 'Name'}</th>
        <th>Lat</th>
        <th>Lng</th>
        <th>${isEs ? 'Obs' : 'Obs'}</th>
      </tr>
    </thead>
    <tbody>
      ${waypointRows}
    </tbody>
  </table>` : `
  <h2>${isEs ? 'Waypoints' : 'Waypoints'}</h2>
  <p style="color:#888; font-style:italic;">${isEs ? 'No se han registrado waypoints.' : 'No waypoints recorded.'}</p>
  `}

  <!-- Field notes -->
  <div class="notes-section">
    <h2>${isEs ? 'Notas de campo' : 'Field Notes'}</h2>
    <div class="notes-lines">
      ${Array(10).fill('<div class="line"></div>').join('\n      ')}
    </div>
  </div>

  <!-- Footer -->
  <div class="field-guide-footer">
    Rastrum · ${isEs ? 'Guía de campo generada el' : 'Field guide generated'} ${new Date().toLocaleDateString(isEs ? 'es-MX' : 'en-US')}
    · rastrum.app
  </div>

</body>
</html>`;
}
