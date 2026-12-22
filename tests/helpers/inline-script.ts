/**
 * Runs the `<script is:inline>` of an Astro component as shipped, in the
 * test's happy-dom window. `define:vars` values are passed as parameters.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function inlineScriptSource(component: string): string {
  const src = readFileSync(join(__dirname, '../..', component), 'utf8');
  const m = /<script\b[^>]*\bis:inline\b[^>]*>([\s\S]*?)<\/script>/.exec(src);
  if (!m) throw new Error(`${component} has no <script is:inline>`);
  return m[1];
}

export function runInlineScript(component: string, vars: Record<string, unknown> = {}): void {
  const names = Object.keys(vars);
  new Function(...names, inlineScriptSource(component))(...names.map((n) => vars[n]));
}
