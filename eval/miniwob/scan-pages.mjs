#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// CPU only, no model: replays the start of every MiniWoB++ episode (same task, seed and reset as run-miniwob.mjs) in
// headless Chrome for Testing (temp profile, deleted on exit) and records what Xarvis could and could not see there:
// the exact step 1 snapshot (domObserver.ts, the same code the extension runs), whether the budget cut elements, and
// what the task area holds that the snapshot leaves out (clickable elements with no index, plain text, images, key and
// hover listeners). The miss audit (audit-misses.mjs) reads this file. Task pages are served unmodified from 127.0.0.1;
// any other request is blocked and counted.
//
// node eval/miniwob/scan-pages.mjs [receipt.json]   Output: eval/out/miniwob-scan.json
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { ROOT, PORTS } from '../../scripts/lib/paths.mjs';
import { VENDOR } from '../../scripts/fetch-miniwob.mjs';
import { CFT, OUT } from '../lib/live.mjs';

const receiptPath = process.argv[2] ?? path.join(ROOT, 'eval/receipts/2026-12-14-miniwob-youxai-dom-2b_run_v3_1.json');
const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
const PORT = PORTS.fixtures + 2;
const BASE = `http://127.0.0.1:${PORT}`;
const root = path.join(VENDOR, 'html');

const srv = http.createServer((req, res) => {
  if (!/^127\.0\.0\.1(:\d+)?$/.test(req.headers.host ?? '')) { res.writeHead(421).end(); return; }
  const f = path.resolve(root, '.' + decodeURIComponent((req.url ?? '/').split('?')[0]));
  if (!f.startsWith(root + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404).end(); return; }
  const type = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.gif': 'image/gif', '.svg': 'image/svg+xml' }[path.extname(f)] ?? 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': type }).end(fs.readFileSync(f));
});
await new Promise((r) => srv.listen(PORT, '127.0.0.1', r));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-scan-'));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry, `import { takeSnapshot, elementFor } from ${JSON.stringify(path.join(ROOT, 'extension/src/content/domObserver.ts'))};
(window as any).X = { takeSnapshot, elementFor };`);
await build({ entryPoints: [entry], bundle: true, format: 'iife', outfile: path.join(tmp, 'x.js'), logLevel: 'error' });
const X = fs.readFileSync(path.join(tmp, 'x.js'), 'utf8');

// Records every listener a page adds, before any page script runs (jQuery binds through addEventListener too).
const RECORD = `(() => {
  const L = new WeakMap(); window.__L = L; window.__G = [];
  const orig = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, fn, o) {
    if (this instanceof Element) { let s = L.get(this); if (!s) L.set(this, s = new Set()); s.add(type); }
    else window.__G.push(type);
    return orig.call(this, type, fn, o);
  };
})();`;

const browser = await chromium.launch({ headless: true, executablePath: CFT });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
let blocked = 0;
await ctx.route('**/*', (r) => (r.request().url().startsWith(BASE + '/') ? r.continue() : (blocked++, r.abort())));
await ctx.addInitScript(RECORD);
const page = await ctx.newPage();

const pairs = receipt.episodes.map((e) => ({ task: e.task, seed: e.seed, utterance: e.utterance }));
const out = { at: new Date().toISOString(), receipt: path.relative(ROOT, receiptPath), viewport: '1280x800', episodes: [] };
const t0 = Date.now();
for (const [i, p] of pairs.entries()) {
  await page.goto(`${BASE}/miniwob/${p.task}.html`, { waitUntil: 'load' });
  await page.waitForFunction(() => typeof core !== 'undefined' && core.cover_div != null, null, { timeout: 15000 });
  await page.evaluate(({ seed }) => { core.EPISODE_MAX_TIME = 600000; Math.seedrandom(seed); core.setDataMode('train'); core.startEpisodeReal(); }, { seed: p.seed });
  for (let k = 0; k < 20 && !(await page.evaluate(() => WOB_TASK_READY === true)); k++) await new Promise((r) => setTimeout(r, 50));
  await page.addScriptTag({ content: X });
  const r = await page.evaluate(() => {
    const txt = (s) => (s ?? '').replace(/\s+/g, ' ').trim();
    const u = (() => { const v = core.getUtterance(); return typeof v === 'string' ? v : v?.utterance; })();
    const snap = window.X.takeSnapshot();
    const indexed = new Set(Object.keys(snap.index).map((id) => window.X.elementFor(id)));
    const area = document.getElementById('area') ?? document.body;
    const all = [area, ...area.querySelectorAll('*')];
    const vis = (el) => { const b = el.getBoundingClientRect(); const cs = getComputedStyle(el); return b.width > 0 && b.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
    const reach = (el) => { for (let p = el; p && p !== area.parentElement; p = p.parentElement) if (indexed.has(p)) return true; for (const d of el.querySelectorAll('*')) if (indexed.has(d)) return true; return false; };
    // Event types bound to each element: direct listeners, jQuery delegated handlers (selector on an ancestor), on* properties.
    const types = new Map();
    const add = (el, t) => { let s = types.get(el); if (!s) types.set(el, s = new Set()); s.add(t); };
    for (const el of [document.body, ...all]) {
      for (const t of window.__L.get(el) ?? []) add(el, t);
      for (const t of ['click', 'mousedown', 'mouseup', 'dblclick', 'mouseover', 'mouseenter', 'keydown', 'keypress', 'keyup', 'contextmenu']) if (typeof el['on' + t] === 'function') add(el, t);
      const ev = window.jQuery?._data?.(el, 'events');
      if (ev) for (const [t, hs] of Object.entries(ev)) for (const h of hs) {
        if (h.selector) { let ds = []; try { ds = window.jQuery(el).find(h.selector).toArray(); } catch { ds = []; } for (const d of ds) add(d, t); } else add(el, t);
      }
    }
    const CLICK = ['click', 'mousedown', 'mouseup'];
    const clickables = all.filter((el) => vis(el) && ([...(types.get(el) ?? [])].some((t) => CLICK.includes(t)) || getComputedStyle(el).cursor === 'pointer'));
    // The innermost clickable elements that the snapshot cannot reach.
    const unreached = clickables.filter((el) => !reach(el) && !clickables.some((c) => c !== el && el.contains(c) && !reach(c)));
    const has = (ts) => all.some((el) => [...(types.get(el) ?? [])].some((t) => ts.includes(t))) || [...(types.get(document.body) ?? [])].some((t) => ts.includes(t));
    const global = new Set(window.__G);
    const hoverCss = [...document.styleSheets].some((s) => { try { return [...s.cssRules].some((r) => /:hover/.test(r.selectorText ?? '') && /display|visibility|opacity/.test(r.cssText)); } catch { return false; } });
    const areaText = txt(area.innerText);
    const snapLow = snap.text.toLowerCase();
    const words = [...new Set(areaText.toLowerCase().match(/[a-z0-9][a-z0-9'.-]*/g) ?? [])];
    const quoted = [...(u ?? '').matchAll(/"([^"]+)"|'([^']+)'/g)].map((m) => m[1] ?? m[2]);
    return {
      utteranceMatches: null, utterance: u,
      snap: { text: snap.text, elements: snap.elements, omitted: snap.omitted, chars: snap.chars, tokens: snap.tokens },
      area: {
        nodes: all.length, textChars: areaText.length, words: words.length,
        wordsInSnapshot: words.filter((w) => snapLow.includes(w)).length,
        imgs: area.querySelectorAll('img').length, imgsAlt: [...area.querySelectorAll('img')].filter((i) => i.alt || i.title).length,
        svg: area.querySelectorAll('svg').length, canvas: area.querySelectorAll('canvas').length, iframes: area.querySelectorAll('iframe').length,
        clickables: clickables.length,
        unreachedClickables: unreached.length,
        unreachedSample: unreached.slice(0, 12).map((el) => `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''} "${txt(el.textContent).slice(0, 30)}"`),
        keyListeners: has(['keydown', 'keypress', 'keyup']) || ['keydown', 'keypress', 'keyup'].some((t) => global.has(t)),
        hoverListeners: has(['mouseover', 'mouseenter', 'mouseout', 'mouseleave', 'mousemove']) || ['mouseover', 'mouseenter', 'mousemove'].some((t) => global.has(t)),
        hoverCss, dblclick: has(['dblclick']), contextmenu: has(['contextmenu']),
      },
      quoted: quoted.map((q) => ({ q, inSnapshot: snapLow.includes(q.toLowerCase()), inAreaText: areaText.toLowerCase().includes(q.toLowerCase()) })),
    };
  });
  r.utteranceMatches = r.utterance === p.utterance;
  out.episodes.push({ task: p.task, seed: p.seed, ...r });
  if (i % 25 === 0) console.log(`${i + 1}/${pairs.length} ${p.task}#${p.seed} ${((Date.now() - t0) / 1000).toFixed(0)} s`);
}
out.blockedRequests = blocked;
out.utteranceMismatches = out.episodes.filter((e) => !e.utteranceMatches).map((e) => `${e.task}#${e.seed}`);
await browser.close();
srv.close();
fs.rmSync(tmp, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'miniwob-scan.json'), JSON.stringify(out, null, 1));
console.log(`scanned ${out.episodes.length} episodes in ${((Date.now() - t0) / 1000).toFixed(0)} s; utterance mismatches ${out.utteranceMismatches.length}; blocked requests ${blocked}; truncated snapshots ${out.episodes.filter((e) => e.snap.omitted > 0).length}`);
