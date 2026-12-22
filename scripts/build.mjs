// SPDX-License-Identifier: Apache-2.0
// Build the unpacked MV3 extension into dist/extension with esbuild. No runtime dependencies are bundled
// besides the vendored youxai-webgpu engine (plain TypeScript and WGSL strings, 0 B of WASM).
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { ROOT } from './lib/paths.mjs';

const OUT = path.join(ROOT, 'dist/extension');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const common = { bundle: true, target: 'chrome121', minify: process.argv.includes('--minify'), sourcemap: false, legalComments: 'none', logLevel: 'warning' };
await build({ ...common, entryPoints: { background: 'extension/src/background.ts' }, format: 'esm', outdir: OUT });
await build({ ...common, entryPoints: { offscreen: 'extension/src/offscreen/offscreen.ts' }, format: 'esm', outdir: OUT });
await build({ ...common, entryPoints: { sidepanel: 'extension/src/sidepanel/sidepanel.ts' }, format: 'esm', outdir: OUT });
await build({ ...common, entryPoints: { mic: 'extension/src/sidepanel/mic.ts' }, format: 'esm', outdir: OUT });
await build({ ...common, entryPoints: { content: 'extension/src/content/index.ts' }, format: 'iife', outdir: OUT });
// The listener recorder runs in the page's MAIN world at document_start (manifest content_scripts, world MAIN).
await build({ ...common, entryPoints: { recorder: 'extension/src/content/recorder.ts' }, format: 'iife', outdir: OUT });
for (const f of fs.readdirSync(path.join(ROOT, 'extension/static'))) fs.copyFileSync(path.join(ROOT, 'extension/static', f), path.join(OUT, f));
fs.copyFileSync(path.join(ROOT, 'extension/vendor/youxai-webgpu/LICENSE'), path.join(OUT, 'LICENSE'));
fs.copyFileSync(path.join(ROOT, 'extension/vendor/youxai-webgpu/NOTICE'), path.join(OUT, 'NOTICE'));

const sizes = {};
let wasm = 0;
for (const f of fs.readdirSync(OUT)) {
  const n = fs.statSync(path.join(OUT, f)).size;
  sizes[f] = n;
  if (f.endsWith('.wasm')) wasm += n;
}
const js = Object.entries(sizes).filter(([f]) => f.endsWith('.js')).reduce((a, [, n]) => a + n, 0);
console.log(JSON.stringify({ out: path.relative(ROOT, OUT), sizes, jsBytes: js, wasmBytes: wasm }, null, 2));
