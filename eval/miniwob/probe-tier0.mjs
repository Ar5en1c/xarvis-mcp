#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// CPU only: would the Tier 0 extractor (eval/compress/tier0.js, which a content script can run: it sees no event
// listeners, only DOM, ARIA and computed style) give the G1 targets an entry? For every missed episode whose task has a
// required first stage click target with no snapshot id (eval/out/miniwob-replay-*.json), reset the episode and check
// whether those elements become Tier 0 candidates, and with what name.
// node eval/miniwob/probe-tier0.mjs   Output: eval/out/miniwob-probe-tier0.json
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { chromium } from 'playwright-core';
import { ROOT, PORTS } from '../../scripts/lib/paths.mjs';
import { VENDOR } from '../../scripts/fetch-miniwob.mjs';
import { CFT, OUT } from '../lib/live.mjs';

const REPLAY = JSON.parse(fs.readFileSync(path.join(OUT, 'miniwob-replay-youxai-dom-2b_run_v3_1.json'), 'utf8'));
const REQ = Object.fromEntries(JSON.parse(fs.readFileSync(path.join(ROOT, 'eval/miniwob/task-requirements.json'), 'utf8')).tasks.map((t) => [t.task, t]));
const T0 = fs.readFileSync(path.join(ROOT, 'eval/compress/tier0.js'), 'utf8');
const PORT = PORTS.fixtures + 2, BASE = `http://127.0.0.1:${PORT}`, root = path.join(VENDOR, 'html');
const srv = http.createServer((req, res) => {
  if (!/^127\.0\.0\.1(:\d+)?$/.test(req.headers.host ?? '')) { res.writeHead(421).end(); return; }
  const f = path.resolve(root, '.' + decodeURIComponent((req.url ?? '/').split('?')[0]));
  if (!f.startsWith(root + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.gif': 'image/gif' }[path.extname(f)] ?? 'application/octet-stream' }).end(fs.readFileSync(f));
});
await new Promise((r) => srv.listen(PORT, '127.0.0.1', r));
const browser = await chromium.launch({ headless: true, executablePath: CFT });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
let blocked = 0;
await ctx.route('**/*', (r) => (r.request().url().startsWith(BASE + '/') ? r.continue() : (blocked++, r.abort())));
const page = await ctx.newPage();
const out = { at: new Date().toISOString(), episodes: [] };
for (const e of REPLAY.episodes) {
  const ops = e.start.ops.filter((o) => o.op === 'click' && o.matches > 0 && o.reachable === 0);
  if (!ops.length) continue;
  await page.goto(`${BASE}/miniwob/${e.task}.html`, { waitUntil: 'load' });
  await page.waitForFunction(() => typeof core !== 'undefined' && core.cover_div != null, null, { timeout: 15000 });
  await page.evaluate(({ seed }) => { core.EPISODE_MAX_TIME = 600000; Math.seedrandom(seed); core.setDataMode('train'); core.startEpisodeReal(); }, { seed: e.seed });
  for (let k = 0; k < 20 && !(await page.evaluate(() => WOB_TASK_READY === true)); k++) await new Promise((r) => setTimeout(r, 50));
  await page.addScriptTag({ content: T0 });
  const r = await page.evaluate((sels) => {
    const { cand } = window.XT0.extract();
    return sels.map((sel) => {
      const els = [...document.querySelectorAll(sel)];
      const hit = els.map((el) => cand.find((c) => c.kind === 'act' && (c.el === el || el.contains(c.el))));
      // Why an element got no entry, by the pointer cursor rule in tier0.js: no pointer cursor, 4 or more children, a
      // parent with a pointer cursor (the rule keeps only the outermost), else other (hidden, or inside a kept control).
      const miss = { noPointer: 0, parentPointer: 0, manyChildren: 0, other: 0 };
      els.forEach((el, i) => {
        if (hit[i]) return;
        if (getComputedStyle(el).cursor !== 'pointer') miss.noPointer++;
        else if (el.children.length >= 4) miss.manyChildren++;
        else if (el.parentElement && getComputedStyle(el.parentElement).cursor === 'pointer') miss.parentPointer++;
        else miss.other++;
      });
      return { selector: sel, matches: els.length, covered: hit.filter(Boolean).length, named: hit.filter((c) => c && c.name).length, miss, sample: hit.filter(Boolean).slice(0, 3).map((c) => `${c.role} "${c.name}"`) };
    });
  }, ops.map((o) => o.selector));
  out.episodes.push({ task: e.task, seed: e.seed, ops: r });
}
out.blockedRequests = blocked;
await browser.close(); srv.close();
fs.writeFileSync(path.join(OUT, 'miniwob-probe-tier0.json'), JSON.stringify(out, null, 1));
const all = out.episodes.flatMap((x) => x.ops);
console.log(`episodes ${out.episodes.length}; target groups ${all.length}; elements ${all.reduce((s, o) => s + o.matches, 0)}, covered by Tier 0 ${all.reduce((s, o) => s + o.covered, 0)}, of those with a name ${all.reduce((s, o) => s + o.named, 0)}; blocked ${blocked}`);
const byTask = {};
for (const x of out.episodes) for (const o of x.ops) { const t = (byTask[x.task] ??= { m: 0, c: 0, n: 0, s: o.sample }); t.m += o.matches; t.c += o.covered; t.n += o.named; }
for (const [t, v] of Object.entries(byTask)) console.log(t.padEnd(28), `${v.c}/${v.m} covered, ${v.n} named`, v.s.join(' | '));
