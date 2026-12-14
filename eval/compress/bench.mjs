#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Snapshot size and goal recall on heavy local pages (eval/compress/fixtures, goals in eval/compress/goals.json).
// For each page, in headless Chrome for Testing (temp profile, deleted on exit; every request not to 127.0.0.1 blocked):
//   pw     Playwright's AI snapshot (page.ariaSnapshot({ mode: 'ai' }), what @playwright/mcp sends), full page
//   xarvis the current Xarvis snapshot (domObserver.ts, 800 token budget), what the extension sends today
//   t0     Tier 0 (tier0.js): every visible actionable element with name, role, state, context, box, occlusion
//   t1lex  Tier 0 ranked for the goal by the Tier 1 lexical baseline (rank.mjs), cut to the top K
// Tokens are counted with the Qwen3.5 tokenizer (vendored youxai-webgpu BpeTokenizer). Recall@K: a goal counts when
// one of its gold elements is among the first K candidates (pw and xarvis: the first K actionable entries in page order,
// as plain truncation would keep them). Candidate texts go to eval/out/compress-cands.json for the model arm.
//
// node eval/compress/bench.mjs   Output: eval/out/compress-cpu.json
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { ROOT, PORTS, BASE_QWEN_DIR } from '../../scripts/lib/paths.mjs';
import { CFT, OUT } from '../lib/live.mjs';
import { rankLexical } from './rank.mjs';

const DIR = path.join(ROOT, 'eval/compress');
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const FIX = path.resolve(opt('fixtures', path.join(DIR, 'fixtures')));
const goals = JSON.parse(fs.readFileSync(opt('goals', path.join(DIR, 'goals.json')), 'utf8'));
const OUT_NAME = opt('out', 'compress-cpu');
const KS = [15, 25, 40];
const BUDGETS = [400, 800];
// The vendored engine imports without file extensions, so the tokenizer is bundled for Node first.
const tokDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-tok-'));
await build({ entryPoints: [path.join(ROOT, 'extension/vendor/youxai-webgpu/src/decoder/tokenizer.ts')], bundle: true, format: 'esm', platform: 'node', outfile: path.join(tokDir, 'tok.mjs'), logLevel: 'error' });
const { BpeTokenizer } = await import(path.join(tokDir, 'tok.mjs'));
fs.rmSync(tokDir, { recursive: true, force: true });
const tok = new BpeTokenizer(JSON.parse(fs.readFileSync(path.join(BASE_QWEN_DIR, 'tokenizer.json'), 'utf8')), []);
const ntok = (s) => tok.encode(s).length;

const PORT = PORTS.fixtures + 3;
const BASE = `http://127.0.0.1:${PORT}`;
const srv = http.createServer((req, res) => {
  if (!/^127\.0\.0\.1(:\d+)?$/.test(req.headers.host ?? '')) { res.writeHead(421).end(); return; }
  const f = path.resolve(FIX, '.' + decodeURIComponent((req.url ?? '/').split('?')[0]));
  if (!f.startsWith(FIX + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' }[path.extname(f)] ?? 'application/octet-stream' }).end(fs.readFileSync(f));
});
await new Promise((r) => srv.listen(PORT, '127.0.0.1', r));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-compress-'));
fs.writeFileSync(path.join(tmp, 'entry.ts'), `import { takeSnapshot, elementFor } from ${JSON.stringify(path.join(ROOT, 'extension/src/content/domObserver.ts'))};
(window as any).X = { takeSnapshot, elementFor };`);
await build({ entryPoints: [path.join(tmp, 'entry.ts')], bundle: true, format: 'iife', outfile: path.join(tmp, 'x.js'), logLevel: 'error' });
const XBUNDLE = fs.readFileSync(path.join(tmp, 'x.js'), 'utf8');
const T0 = fs.readFileSync(path.join(DIR, 'tier0.js'), 'utf8');

const browser = await chromium.launch({ headless: true, executablePath: CFT });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
let blocked = 0;
await ctx.route('**/*', (r) => (r.request().url().startsWith(BASE + '/') ? r.continue() : (blocked++, r.abort())));
// Gold selectors may point into an open shadow root (flight-3): look there too.
await ctx.addInitScript(() => { window.__dq = (sel) => { const walk = (root) => { const f = root.querySelector(sel); if (f) return f; for (const el of root.querySelectorAll('*')) if (el.shadowRoot) { const r = walk(el.shadowRoot); if (r) return r; } return null; }; return walk(document); }; });
const page = await ctx.newPage();

const pages = [...new Set(goals.map((g) => g.page))];
const out = { at: new Date().toISOString(), viewport: '1280x800', tokenizer: 'Qwen3.5 (tokenizer.json of ' + path.basename(BASE_QWEN_DIR) + ')', ks: KS, budgets: BUDGETS, pages: [], goals: [] };
const candsOut = { pages: {} };
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0; };
for (const file of pages) {
  const pg = goals.filter((g) => g.page === file);
  const load = async () => { await page.goto(`${BASE}/${file}`, { waitUntil: 'load' }); await page.evaluate(() => window.scrollTo(0, 0)); };
  await load();
  // Playwright AI snapshot, 3 runs for latency (the snapshot text is the same each time).
  const pwMs = [];
  let pw = '';
  for (let r = 0; r < 3; r++) { const t = performance.now(); pw = await page.ariaSnapshot({ mode: 'ai' }); pwMs.push(performance.now() - t); }
  const refs = [...pw.matchAll(/\[ref=(e\d+)\]/g)].map((m) => m[1]);
  // Which ref each gold element got, and the order of actionable refs (lines with a widget role).
  const actRefs = [...pw.matchAll(/^\s*- (button|link|textbox|checkbox|radio|switch|combobox|searchbox|slider|spinbutton|tab|option|menuitem|menuitemcheckbox|menuitemradio|treeitem|gridcell)\b[^\n]*\[ref=(e\d+)\]/gm)].map((m) => m[2]);
  const goldHandles = {};
  for (const g of pg) goldHandles[g.id] = g.gold;
  const pwRefOf = {};
  for (const ref of refs) {
    const h = await page.locator(`aria-ref=${ref}`).elementHandle({ timeout: 1000 }).catch(() => null);
    if (!h) continue;
    const hits = await h.evaluate((el, gs) => Object.entries(gs).filter(([, sels]) => sels.some((s) => window.__dq(s) === el)).map(([id]) => id), goldHandles);
    for (const id of hits) (pwRefOf[id] ??= []).push(ref);
    await h.dispose();
  }
  // Xarvis snapshot as the extension takes it.
  await page.addScriptTag({ content: XBUNDLE });
  const xs = await page.evaluate((gs) => {
    const t = performance.now(); const s = window.X.takeSnapshot(); const ms = performance.now() - t;
    const ids = Object.keys(s.index);
    const pos = {};
    for (const [gid, sels] of Object.entries(gs)) { const els = sels.map((q) => window.__dq(q)); const i = ids.findIndex((id) => { const e = window.X.elementFor(id); return els.some((g) => g && (g === e || e.contains(g) || g.contains(e))); }); pos[gid] = i; }
    return { text: s.text, elements: s.elements, omitted: s.omitted, ms, pos };
  }, goldHandles);
  // Tier 0, 5 runs for latency.
  await page.addScriptTag({ content: T0 });
  const t0 = await page.evaluate((gs) => {
    const ms = [];
    let r;
    for (let k = 0; k < 5; k++) { r = window.XT0.extract(); ms.push(r.ms); }
    const gold = {};
    for (const [gid, sels] of Object.entries(gs)) {
      const els = sels.map((q) => window.__dq(q));
      // A gold element maps to the candidate that is it, else the closest candidate that contains it or that it contains.
      gold[gid] = r.cand.filter((c) => c.kind === 'act' && els.some((g) => g && (g === c.el || c.el.contains(g) || g.contains(c.el)))).map((c) => c.i);
    }
    const meta = { url: location.pathname, title: document.title, scroll: [scrollY, document.documentElement.scrollHeight] };
    const cands = r.cand.map(({ el, ...c }) => c);
    return { ms, nodes: r.nodes, cands, gold, meta, full: window.XT0.render(r.cand, meta) };
  }, goldHandles);
  const actCount = t0.cands.filter((c) => c.kind === 'act').length;
  const rec = {
    page: file, domNodes: t0.nodes, goals: pg.length,
    pw: { chars: pw.length, tokens: ntok(pw), msMedian: med(pwMs), refs: refs.length, actionableRefs: actRefs.length },
    xarvis: { chars: xs.text.length, tokens: ntok(xs.text), msMedian: xs.ms, elements: xs.elements, omitted: xs.omitted },
    t0: { chars: t0.full.length, tokens: ntok(t0.full), msMedian: med(t0.ms), msAll: t0.ms.map((x) => +x.toFixed(2)), candidates: t0.cands.length, actionable: actCount, occluded: t0.cands.filter((c) => c.occ).length, offscreen: t0.cands.filter((c) => c.kind === 'act' && !c.vp).length },
  };
  out.pages.push(rec);
  candsOut.pages[file] = { meta: t0.meta, cands: t0.cands };
  const byId = new Map(t0.cands.map((c) => [c.i, c]));
  const renderIds = (ids) => {
    const keep = [...ids].sort((a, b) => a - b).map((i) => byId.get(i));
    // Pruned output keeps the visible headings and dialogs too (they are cheap and tell the model where it is).
    return JSON.stringify(t0.meta) + '\n' + keep.map((c) => JSON.stringify(Object.fromEntries(Object.entries({ i: c.i, r: c.role, n: c.name, c: c.ctx, v: c.val, o: c.opts, s: c.st, off: c.vp ? undefined : 1, occ: c.occ ? 1 : undefined }).filter(([, v]) => v !== undefined)))).join('\n');
  };
  for (const g of pg) {
    const t = performance.now();
    const order = rankLexical(g.goal, t0.cands);
    const rankMs = performance.now() - t;
    const gold = t0.gold[g.id];
    const firstRank = Math.min(...gold.map((i) => order.indexOf(i)).filter((r) => r >= 0), Infinity);
    const pwFirst = Math.min(...(pwRefOf[g.id] ?? []).map((r) => actRefs.indexOf(r)).filter((r) => r >= 0), Infinity);
    const gr = {
      id: g.id, page: file, type: g.type, belowFold: !!g.below_fold, occluded: !!g.occluded, goal: g.goal, goldCandidates: gold,
      pw: { listed: !!pwRefOf[g.id], firstActionableIndex: Number.isFinite(pwFirst) ? pwFirst : null, recallAtK: Object.fromEntries(KS.map((k) => [k, pwFirst < k])) },
      xarvis: { listed: xs.pos[g.id] >= 0, index: xs.pos[g.id], recallAtK: Object.fromEntries(KS.map((k) => [k, xs.pos[g.id] >= 0 && xs.pos[g.id] < k])) },
      t0: { listed: gold.length > 0 },
      t1lex: { rank: Number.isFinite(firstRank) ? firstRank : null, rankMs, recallAtK: {}, tokensAtK: {}, budget: {} },
    };
    for (const k of KS) { gr.t1lex.recallAtK[k] = firstRank < k; gr.t1lex.tokensAtK[k] = ntok(renderIds(order.slice(0, k))); }
    for (const B of BUDGETS) {
      // Largest top-N that fits the token budget.
      let n = 0; while (n < order.length && ntok(renderIds(order.slice(0, n + 1))) <= B) n++;
      gr.t1lex.budget[B] = { n, hit: firstRank < n };
    }
    out.goals.push(gr);
  }
  console.log(`${file}: pw ${rec.pw.tokens} tok, xarvis ${rec.xarvis.tokens} (omitted ${rec.xarvis.omitted}), t0 ${rec.t0.tokens} tok ${rec.t0.msMedian.toFixed(1)} ms, ${actCount} actionable`);
}
out.blockedRequests = blocked;
await browser.close();
srv.close();
fs.rmSync(tmp, { recursive: true, force: true });
fs.writeFileSync(path.join(OUT, `${OUT_NAME}.json`), JSON.stringify(out, null, 1));
fs.writeFileSync(path.join(OUT, `${OUT_NAME.replace('cpu', 'cands')}.json`), JSON.stringify({ goals, ...candsOut }));
const G = out.goals, n = G.length;
const pct = (x) => `${x}/${n} (${((100 * x) / n).toFixed(0)}%)`;
console.log(`goals ${n}; blocked requests ${blocked}`);
for (const k of KS) console.log(`recall@${k}: pw-truncate ${pct(G.filter((g) => g.pw.recallAtK[k]).length)}, xarvis ${pct(G.filter((g) => g.xarvis.recallAtK[k]).length)}, t1lex ${pct(G.filter((g) => g.t1lex.recallAtK[k]).length)}`);
console.log(`listed at all: pw ${pct(G.filter((g) => g.pw.listed).length)}, xarvis ${pct(G.filter((g) => g.xarvis.listed).length)}, t0 ${pct(G.filter((g) => g.t0.listed).length)}`);
