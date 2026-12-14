#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// CPU only, no model: for every episode a run missed, reset the same task and seed (as run-miniwob.mjs does) in headless
// Chrome for Testing (temp profile, deleted on exit), then
//   1. check the task's required elements and reads (eval/miniwob/task-requirements.json) against the step 1 snapshot:
//      does each required click target have a snapshot id, and does each string the task needs read appear in it;
//   2. replay the model's own executed actions from the receipt, in order, with the real domObserver.ts and
//      actionExecutor.ts, taking the snapshot before each one, to see every page state the model saw: how big each
//      snapshot was and whether the 800 token budget cut anything. The replayed run's MiniWoB reward is compared with the
//      receipt's as a fidelity check (timing can differ: the live loop took about 2 s a step, the replay waits 600 ms).
// Pages are served unmodified from 127.0.0.1; any other request is blocked and counted.
//
// node eval/miniwob/replay-misses.mjs [receipt.json]   Output: eval/out/miniwob-replay-<model>.json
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
const reqPath = path.join(ROOT, 'eval/miniwob/task-requirements.json');
const reqs = fs.existsSync(reqPath) ? Object.fromEntries(JSON.parse(fs.readFileSync(reqPath, 'utf8')).tasks.map((t) => [t.task, t])) : {};
const PORT = PORTS.fixtures + 2;
const BASE = `http://127.0.0.1:${PORT}`;
const root = path.join(VENDOR, 'html');
const srv = http.createServer((req, res) => {
  if (!/^127\.0\.0\.1(:\d+)?$/.test(req.headers.host ?? '')) { res.writeHead(421).end(); return; }
  const f = path.resolve(root, '.' + decodeURIComponent((req.url ?? '/').split('?')[0]));
  if (!f.startsWith(root + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.gif': 'image/gif', '.svg': 'image/svg+xml' }[path.extname(f)] ?? 'application/octet-stream' }).end(fs.readFileSync(f));
});
await new Promise((r) => srv.listen(PORT, '127.0.0.1', r));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-replay-'));
fs.writeFileSync(path.join(tmp, 'entry.ts'), `import { takeSnapshot, elementFor, snapshotGen } from ${JSON.stringify(path.join(ROOT, 'extension/src/content/domObserver.ts'))};
import { execute } from ${JSON.stringify(path.join(ROOT, 'extension/src/content/actionExecutor.ts'))};
(window as any).X = { takeSnapshot, elementFor, snapshotGen, execute };`);
await build({ entryPoints: [path.join(tmp, 'entry.ts')], bundle: true, format: 'iife', outfile: path.join(tmp, 'x.js'), logLevel: 'error' });
const X = fs.readFileSync(path.join(tmp, 'x.js'), 'utf8');
fs.rmSync(tmp, { recursive: true, force: true });

const browser = await chromium.launch({ headless: true, executablePath: CFT });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
let blocked = 0;
await ctx.route('**/*', (r) => (r.request().url().startsWith(BASE + '/') ? r.continue() : (blocked++, r.abort())));
const page = await ctx.newPage();
page.on('dialog', (d) => d.dismiss().catch(() => {}));

async function reset(task, seed) {
  await page.goto(`${BASE}/miniwob/${task}.html`, { waitUntil: 'load' });
  await page.waitForFunction(() => typeof core !== 'undefined' && core.cover_div != null, null, { timeout: 15000 });
  await page.evaluate(({ seed }) => { core.EPISODE_MAX_TIME = 600000; Math.seedrandom(seed); core.setDataMode('train'); core.startEpisodeReal(); }, { seed });
  for (let k = 0; k < 20 && !(await page.evaluate(() => WOB_TASK_READY === true)); k++) await new Promise((r) => setTimeout(r, 50));
  await page.addScriptTag({ content: X });
}

const missed = receipt.episodes.filter((e) => !e.success);
const out = { at: new Date().toISOString(), receipt: path.relative(ROOT, receiptPath), requirements: fs.existsSync(reqPath) ? path.relative(ROOT, reqPath) : null, episodes: [] };
const t0 = Date.now();
for (const [n, e] of missed.entries()) {
  await reset(e.task, e.seed);
  const R = reqs[e.task];
  const start = R?.stages?.find((s) => s.stage === 'start') ?? R?.stages?.[0];
  // 1. Requirements against the step 1 snapshot.
  const check = await page.evaluate(({ ops, reads }) => {
    const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    const snap = window.X.takeSnapshot();
    const indexed = new Set(Object.keys(snap.index).map((id) => window.X.elementFor(id)));
    const reach = (el) => { for (let p = el; p; p = p.parentElement) if (indexed.has(p)) return true; for (const d of el.querySelectorAll('*')) if (indexed.has(d)) return true; return false; };
    const opRes = ops.map((o) => {
      let els = []; try { els = [...document.querySelectorAll(o.selector)]; } catch { return { op: o.op, selector: o.selector, error: 'bad selector' }; }
      return { op: o.op, selector: o.selector, matches: els.length, reachable: els.filter(reach).length };
    });
    const st = norm(snap.text);
    const readRes = reads.map((r) => {
      if (!r.expr) return { what: r.what, source: r.source, value: null };
      let v; try { v = (0, eval)(r.expr); } catch (err) { return { what: r.what, source: r.source, error: String(err).slice(0, 80) }; }
      const vals = (Array.isArray(v) ? v : [v]).map(norm).filter(Boolean);
      return { what: r.what, source: r.source, values: vals.slice(0, 6), inSnapshot: vals.length ? vals.filter((x) => st.includes(x)).length / vals.length : null };
    });
    return { ops: opRes, reads: readRes, snap: { tokens: snap.tokens, elements: snap.elements, omitted: snap.omitted } };
  }, { ops: (start?.do ?? []).filter((o) => o.selector), reads: start?.read ?? [] });
  // 2. Replay the executed actions.
  const states = [];
  let replayErr = null;
  for (const s of (e.steps ?? []).filter((s) => s.outcome.startsWith('ok'))) {
    let a; try { a = JSON.parse(s.raw); } catch { continue; }
    if (a.action === 'done' || a.action === 'ask_user') break;
    const r = await page.evaluate(async (a) => {
      const snap = window.X.takeSnapshot();
      const info = { tokens: snap.tokens, elements: snap.elements, omitted: snap.omitted, label: a.target ? snap.index[a.target]?.label ?? null : null };
      if (a.target && !snap.index[a.target]) return { ...info, ran: false, detail: 'target id not in the replayed snapshot' };
      const res = await window.X.execute(a, true, { gen: window.X.snapshotGen(), label: a.target ? snap.index[a.target].label : undefined });
      return { ...info, ran: res.ok, detail: res.detail ?? null };
    }, a).catch((err) => ({ error: err.message.slice(0, 120) }));
    states.push({ step: s.step, action: a.action, target: a.target, ...r });
    if (r.error) { replayErr = r.error; break; }
    await new Promise((res) => setTimeout(res, 600));
    if (await page.evaluate(() => WOB_DONE_GLOBAL)) break;
  }
  const last = await page.evaluate(() => { const s = window.X.takeSnapshot(); return { tokens: s.tokens, elements: s.elements, omitted: s.omitted }; }).catch(() => null);
  const wob = await page.evaluate(() => ({ done: WOB_DONE_GLOBAL, raw: WOB_RAW_REWARD_GLOBAL })).catch(() => null);
  out.episodes.push({ task: e.task, seed: e.seed, status: e.status, receiptWob: e.wob, replayWob: wob, start: check, states, final: last, replayErr });
  if (n % 20 === 0) console.log(`${n + 1}/${missed.length} ${e.task}#${e.seed} ${((Date.now() - t0) / 1000).toFixed(0)} s`);
}
out.blockedRequests = blocked;
await browser.close();
srv.close();
const name = path.basename(receiptPath, '.json').replace(/^\d{4}-\d{2}-\d{2}-miniwob-/, '');
fs.writeFileSync(path.join(OUT, `miniwob-replay-${name}.json`), JSON.stringify(out, null, 1));
const E = out.episodes;
const cut = E.filter((x) => (x.start.snap.omitted > 0) || x.states.some((s) => s.omitted > 0) || (x.final?.omitted > 0)).length;
const maxTok = Math.max(...E.flatMap((x) => [x.start.snap.tokens, ...x.states.map((s) => s.tokens ?? 0), x.final?.tokens ?? 0]));
const agree = E.filter((x) => (x.replayWob?.done === x.receiptWob?.done) && (!x.receiptWob?.done || x.replayWob?.raw === x.receiptWob?.raw)).length;
console.log(`replayed ${E.length} missed episodes in ${((Date.now() - t0) / 1000).toFixed(0)} s; states with a cut snapshot: ${cut} episodes; largest snapshot ${maxTok} tokens; replay matches the receipt's WOB outcome in ${agree}/${E.length}; blocked ${blocked}`);
