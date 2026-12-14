#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Tier 1 model arm: rank the Tier 0 candidates that bench.mjs saved (eval/out/compress-cands.json) with a local model on
// WebGPU, zero shot. The model is youxai-fit-0.8b (16 layer Qwen3.5-0.8B scorer, read in place from disk, SHA-256
// checked), used as an embedder: the last token's residual state after layer 16 (engine.prefillHidden), for the goal and
// for each candidate, centered by the page mean, then cosine similarity. Its job-fit ridge head is not used, and nothing
// is trained or tuned on these goals. Also reports the fusion of this ranking with the lexical one (reciprocal rank).
// Headless Chrome for Testing, temp profile deleted on exit, every request not to 127.0.0.1 blocked; takes the shared
// GPU lock (/tmp/m1-gpu.lock) for the whole run.
//
// node eval/compress/bench-model.mjs   Output: eval/out/compress-model.json
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { ROOT, PORTS } from '../../scripts/lib/paths.mjs';
import { CFT, OUT, sleep } from '../lib/live.mjs';
import { rankLexical, rrf } from './rank.mjs';

const FIT_DIR = process.env.XARVIS_FIT_DIR ?? path.join(os.homedir(), 'MyProjects/gemma4-webgpu-engine/.claude/worktrees/consolidate/weights/qwen3.5-0.8b-l16-lora-g32');
const FIT_SHA256 = '2030282258f23efb3bdb794ee345b0db160364b0ed0915cab748f75bfe532fb1'; // youxai-fit-0.8b-webgpu-q4f16 model.safetensors
const KS = [15, 25, 40];
const data = JSON.parse(fs.readFileSync(path.join(OUT, 'compress-cands.json'), 'utf8'));
const t00 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t00) / 1000).toFixed(1).padStart(6)}s]`, ...a);

const sha = await new Promise((res, rej) => { const h = crypto.createHash('sha256'); fs.createReadStream(path.join(FIT_DIR, 'model.safetensors')).on('data', (d) => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej); });
if (sha !== FIT_SHA256) throw Error(`fit-0.8b weights SHA-256 ${sha} is not the published ${FIT_SHA256}`);

// GPU lock, the same directory lock and owner format as eval/lib/live.mjs.
const LOCK = '/tmp/m1-gpu.lock';
for (let i = 0; ; i++) {
  try { fs.mkdirSync(LOCK); fs.writeFileSync(path.join(LOCK, 'owner'), `xarvis-e2e ${process.pid}\n`); break; } catch {
    const owner = (() => { try { return fs.readFileSync(path.join(LOCK, 'owner'), 'utf8').trim(); } catch { return ''; } })();
    const m = owner.match(/^xarvis-e2e (\d+)$/);
    if (m && !(() => { try { process.kill(Number(m[1]), 0); return true; } catch { return false; } })()) { fs.rmSync(LOCK, { recursive: true, force: true }); continue; }
    if (i % 30 === 0) log('waiting for GPU lock', owner);
    await sleep(1000);
  }
}
process.on('exit', () => fs.rmSync(LOCK, { recursive: true, force: true }));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-fit-'));
fs.writeFileSync(path.join(tmp, 'entry.ts'), `import { loadDecoder } from ${JSON.stringify(path.join(ROOT, 'extension/vendor/youxai-webgpu/src/decoder/index.ts'))};
let eng: any = null;
(window as any).E = {
  async load() { const t = performance.now(); eng = await loadDecoder(location.origin + '/m', { maxContext: 1024, prefillChunk: 512, draft: 0 }); await eng.warmup(); return { ms: performance.now() - t, adapter: eng.adapterInfo }; },
  async embed(texts: string[]) {
    const out: number[][] = []; const ms: number[] = [];
    for (const s of texts) { const t = performance.now(); const ids = eng.tok.encode(s); const [h] = await eng.prefillHidden(ids, { taps: [16], savePrefix: false }); ms.push(performance.now() - t); out.push(Array.from(h)); }
    return { out, ms };
  },
};`);
await build({ entryPoints: [path.join(tmp, 'entry.ts')], bundle: true, format: 'iife', target: 'chrome121', outfile: path.join(tmp, 'e.js'), logLevel: 'error' });
const BUNDLE = fs.readFileSync(path.join(tmp, 'e.js'));
fs.rmSync(tmp, { recursive: true, force: true });

const ALLOW = new Set(['config.json', 'tokenizer.json', 'tokenizer_config.json', 'model.safetensors', 'vocab_keep.json', 'trim.json', 'chat_template.jinja']);
const PORT = PORTS.fixtures + 4;
const BASE = `http://127.0.0.1:${PORT}`;
const srv = http.createServer((req, res) => {
  if (!/^127\.0\.0\.1(:\d+)?$/.test(req.headers.host ?? '')) { res.writeHead(421).end(); return; }
  const u = (req.url ?? '/').split('?')[0];
  if (u === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>fit</title><script src="/e.js"></script>'); return; }
  if (u === '/e.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(BUNDLE); return; }
  const name = u.startsWith('/m/') ? u.slice(3) : '';
  if (!ALLOW.has(name) || !fs.existsSync(path.join(FIT_DIR, name))) { res.writeHead(404).end(); return; }
  const f = path.join(FIT_DIR, name), size = fs.statSync(f).size;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  let start = 0, end = size - 1, code = 200;
  if (m) { start = m[1] ? Number(m[1]) : size - Number(m[2]); end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1; code = 206; }
  const h = { 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes', 'Content-Type': name.endsWith('.json') ? 'application/json' : 'application/octet-stream' };
  if (code === 206) h['Content-Range'] = `bytes ${start}-${end}/${size}`;
  res.writeHead(code, h);
  if (req.method === 'HEAD') { res.end(); return; }
  fs.createReadStream(f, { start, end }).pipe(res);
});
await new Promise((r) => srv.listen(PORT, '127.0.0.1', r));

const browser = await chromium.launch({ headless: true, executablePath: CFT, args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan'] });
const ctx = await browser.newContext();
let blocked = 0;
await ctx.route('**/*', (r) => (r.request().url().startsWith(BASE + '/') ? r.continue() : (blocked++, r.abort())));
const page = await ctx.newPage();
page.on('console', (m) => { if (m.type() === 'error') log('page error:', m.text()); });
await page.goto(BASE + '/');
const loaded = await page.evaluate(() => window.E.load());
log('fit-0.8b loaded', `${(loaded.ms / 1000).toFixed(1)} s`, JSON.stringify(loaded.adapter));

const descOf = (c) => `Page element: ${c.role} "${c.name}"${c.ctx ? ` (${c.ctx})` : ''}${c.val ? ` value "${c.val}"` : ''}`;
const goalText = (g) => `Task for a web agent: ${g}\nThe page element to act on next:`;
const center = (vs) => { const d = vs[0].length, mu = new Float64Array(d); for (const v of vs) for (let i = 0; i < d; i++) mu[i] += v[i] / vs.length; return (v) => v.map((x, i) => x - mu[i]); };
const cos = (a, b) => { let s = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { s += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } return s / Math.sqrt(na * nb + 1e-12); };

const out = { at: new Date().toISOString(), model: { name: 'youxai-fit-0.8b (16 layer, q4 g32)', dir: FIT_DIR, sha256: sha, tap: 16, loadMs: loaded.ms, adapter: loaded.adapter }, method: 'zero shot: last token residual after layer 16, centered by the page mean, cosine; no head, no training', pages: [], goals: [] };
for (const [file, pg] of Object.entries(data.pages)) {
  const act = pg.cands.filter((c) => c.kind === 'act');
  const e = await page.evaluate((t) => window.E.embed(t), act.map(descOf));
  const goals = data.goals.filter((g) => g.page === file);
  const ge = await page.evaluate((t) => window.E.embed(t), goals.map((g) => goalText(g.goal)));
  const cen = center(e.out);
  const ev = e.out.map(cen);
  const msSum = e.ms.reduce((a, b) => a + b, 0);
  out.pages.push({ page: file, candidates: act.length, embedMsTotal: msSum, embedMsMedian: [...e.ms].sort((a, b) => a - b)[e.ms.length >> 1], goalEmbedMsMedian: [...ge.ms].sort((a, b) => a - b)[ge.ms.length >> 1] });
  log(`${file}: ${act.length} candidates embedded in ${(msSum / 1000).toFixed(1)} s`);
  goals.forEach((g, gi) => {
    const q = cen(ge.out[gi]);
    const t = performance.now();
    const order = act.map((c, i) => ({ i: c.i, s: cos(q, ev[i]) })).sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.i);
    const rankMs = performance.now() - t;
    const lex = rankLexical(g.goal, pg.cands);
    const fused = rrf([lex, order]);
    const cpu = JSON.parse(fs.readFileSync(path.join(OUT, 'compress-cpu.json'), 'utf8')).goals.find((x) => x.id === g.id);
    const gold = cpu.goldCandidates;
    const first = (o) => { const r = Math.min(...gold.map((i) => o.indexOf(i)).filter((x) => x >= 0), Infinity); return Number.isFinite(r) ? r : null; };
    const R = (o) => { const f = first(o); return { rank: f, recallAtK: Object.fromEntries(KS.map((k) => [k, f !== null && f < k])) }; };
    out.goals.push({ id: g.id, page: file, type: g.type, goalEmbedMs: ge.ms[gi], rankMs, emb: R(order), fused: R(fused) });
  });
}
out.blockedRequests = blocked;
await browser.close();
srv.close();
fs.writeFileSync(path.join(OUT, 'compress-model.json'), JSON.stringify(out, null, 1));
const G = out.goals, n = G.length;
for (const k of KS) log(`recall@${k}: emb ${G.filter((g) => g.emb.recallAtK[k]).length}/${n}, fused ${G.filter((g) => g.fused.recallAtK[k]).length}/${n}`);
log('blocked requests', blocked);
