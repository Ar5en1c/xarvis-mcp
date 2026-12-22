// SPDX-License-Identifier: Apache-2.0
// The 48 goals of eval/compress as spoken commands: for each, the page exactly as the live agent sends it (page text without a goal,
// then up to 8 matches), every listed element, and which one is right. No model. Writes eval/out/bakeoff-cands.json.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import http from 'node:http';
import { build } from 'esbuild'; import { chromium } from 'playwright-core';
import { ROOT, PORTS } from '../../scripts/lib/paths.mjs'; import { CFT } from './browser.mjs';
const FIX = path.join(ROOT, 'eval/compress/fixtures'), goals = JSON.parse(fs.readFileSync(path.join(ROOT, 'eval/compress/goals.json'), 'utf8'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-bake-')); const PORT = PORTS.fixtures + 7, BASE = `http://127.0.0.1:${PORT}`;
fs.writeFileSync(path.join(tmp, 'x.ts'), `import { takeSnapshot, elementFor } from ${JSON.stringify(path.join(ROOT, 'extension/src/content/domObserver.ts'))};\n(window as any).X = { takeSnapshot, elementFor };`);
await build({ entryPoints: [path.join(tmp, 'x.ts')], bundle: true, format: 'iife', outfile: path.join(tmp, 'x.js'), logLevel: 'error' });
await build({ entryPoints: [path.join(ROOT, 'extension/src/content/recorder.ts')], bundle: true, format: 'iife', outfile: path.join(tmp, 'rec.js'), logLevel: 'error' });
const LIB = fs.readFileSync(path.join(tmp, 'x.js'), 'utf8'), REC = fs.readFileSync(path.join(tmp, 'rec.js'), 'utf8'); fs.rmSync(tmp, { recursive: true, force: true });
const srv = http.createServer((q, s) => { const f = path.join(FIX, path.basename(q.url.split('?')[0])); if (!fs.existsSync(f)) { s.writeHead(404).end(); return; } s.writeHead(200, { 'Content-Type': f.endsWith('.css') ? 'text/css' : 'text/html' }).end(fs.readFileSync(f)); });
await new Promise((r) => srv.listen(PORT, '127.0.0.1', r));
const b = await chromium.launch({ headless: true, executablePath: CFT }), ctx = await b.newContext({ viewport: { width: 1280, height: 800 } });
await ctx.route('**/*', (r) => (r.request().url().startsWith(BASE + '/') ? r.continue() : r.abort())); await ctx.addInitScript({ content: REC });
const page = await ctx.newPage(), out = [];
for (const g of goals) {
  await page.goto(`${BASE}/${g.page}`, { waitUntil: 'load' }); await page.addScriptTag({ content: LIB });
  const r = await page.evaluate(({ goal, gold }) => {
    const s = window.X.takeSnapshot({ more: goal });
    const dq = (sel) => { const walk = (root) => { const f = root.querySelector(sel); if (f) return f; for (const el of root.querySelectorAll('*')) if (el.shadowRoot) { const x = walk(el.shadowRoot); if (x) return x; } return null; }; return walk(document); };
    const C = 'a[href],button,input,select,textarea,summary,[role],[tabindex],[onclick],[contenteditable="true"]';
    const ids = Object.keys(s.index), els = ids.map((id) => window.X.elementFor(id));
    // The gold rule of bench-prod.mjs: the element itself, or for a non control the control around it, or the one control that fills it.
    const pick = (t) => { if (!t) return -1; const e = els.indexOf(t); if (e >= 0) return e; if (t.matches(C)) return -1; for (let a = t.parentNode ?? t.host; a; a = a.parentNode ?? a.host) { const i = els.indexOf(a); if (i >= 0) return i; } const inner = els.map((x, i) => [x, i]).filter(([x]) => x && x !== t && t.contains(x)); return inner.length === 1 ? inner[0][1] : -1; };
    const right = gold.map((q) => pick(dq(q))).filter((i) => i >= 0).map((i) => ids[i]);
    return { text: s.text, more: s.more ?? '', index: s.index, omitted: s.omitted, right };
  }, { goal: g.goal, gold: g.gold });
  out.push({ id: g.id, page: g.page, type: g.type, goal: g.goal, ...r });
}
await b.close(); srv.close();
fs.writeFileSync(path.join(ROOT, 'eval/out/bakeoff-cands.json'), JSON.stringify(out, null, 1));
console.log(`${out.length} goals, right element listed in ${out.filter((x) => x.right.length).length}; elements per page ${out.map((x) => Object.keys(x.index).length).filter((_, i) => i % 6 === 0).join(' ')}`);
console.log('not listed:', out.filter((x) => !x.right.length).map((x) => x.id).join(' '));
