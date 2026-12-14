#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Spec step 1 gate: the production snapshot (extension/src/content/domObserver.ts, what the extension sends) on the 8
// compression fixtures and 48 goals, before and after the goal aware snapshot. Arms, each one takeSnapshot() call:
//   before        domObserver.ts at the baseline commit (BASE below, git archive into a temp dir), 800 tokens
//   after         the current domObserver.ts with the MAIN world listener recorder, no goal, 800 tokens
//   after+goal    the same with the goal (Tier 1 BM25), at 400 and at 800 tokens
// A goal counts when its gold element got an id in the snapshot (the gold rule of bench.mjs: the element itself, or for
// a non control the control around it, or the one control that fills it). Tokens: real Qwen3.5 tokenizer.
// Headless Chrome for Testing, temp profile, every request not to 127.0.0.1 blocked.
// node eval/compress/bench-prod.mjs   Output: eval/out/compress-prod.json
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execSync } from 'node:child_process';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { ROOT, PORTS, BASE_QWEN_DIR } from '../../scripts/lib/paths.mjs';
import { CFT, OUT } from '../lib/live.mjs';

export const BASE = '0e3aa70'; // last commit before spec step 1
const DIR = path.join(ROOT, 'eval/compress');
const FIX = path.join(DIR, 'fixtures');
const goals = JSON.parse(fs.readFileSync(path.join(DIR, 'goals.json'), 'utf8'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-prod-'));
try {
  await build({ entryPoints: [path.join(ROOT, 'extension/vendor/youxai-webgpu/src/decoder/tokenizer.ts')], bundle: true, format: 'esm', platform: 'node', outfile: path.join(tmp, 'tok.mjs'), logLevel: 'error' });
  const { BpeTokenizer } = await import(path.join(tmp, 'tok.mjs'));
  const tok = new BpeTokenizer(JSON.parse(fs.readFileSync(path.join(BASE_QWEN_DIR, 'tokenizer.json'), 'utf8')), []);
  const ntok = (s) => tok.encode(s).length;

  // The two snapshot bundles: the baseline tree from git, and the working tree.
  const old = path.join(tmp, 'old');
  fs.mkdirSync(old);
  execSync(`git archive ${BASE} extension/src schema | tar -x -C ${JSON.stringify(old)}`, { cwd: ROOT });
  const bundle = async (root, name) => {
    fs.writeFileSync(path.join(tmp, `${name}.ts`), `import { takeSnapshot, elementFor } from ${JSON.stringify(path.join(root, 'extension/src/content/domObserver.ts'))};
(window as any).${name} = { takeSnapshot, elementFor };`);
    await build({ entryPoints: [path.join(tmp, `${name}.ts`)], bundle: true, format: 'iife', outfile: path.join(tmp, `${name}.js`), logLevel: 'error' });
    return fs.readFileSync(path.join(tmp, `${name}.js`), 'utf8');
  };
  const OLD = await bundle(old, 'XOLD'), NEW = await bundle(ROOT, 'XNEW');
  await build({ entryPoints: [path.join(ROOT, 'extension/src/content/recorder.ts')], bundle: true, format: 'iife', outfile: path.join(tmp, 'rec.js'), logLevel: 'error' });
  const REC = fs.readFileSync(path.join(tmp, 'rec.js'), 'utf8');

  const PORT = PORTS.fixtures + 6, BASEURL = `http://127.0.0.1:${PORT}`;
  const srv = http.createServer((req, res) => {
    if (!/^127\.0\.0\.1(:\d+)?$/.test(req.headers.host ?? '')) { res.writeHead(421).end(); return; }
    const f = path.resolve(FIX, '.' + decodeURIComponent((req.url ?? '/').split('?')[0]));
    if (!f.startsWith(FIX + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' }[path.extname(f)] ?? 'application/octet-stream' }).end(fs.readFileSync(f));
  });
  await new Promise((r) => srv.listen(PORT, '127.0.0.1', r));
  const browser = await chromium.launch({ headless: true, executablePath: CFT });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  let blocked = 0;
  await ctx.route('**/*', (r) => (r.request().url().startsWith(BASEURL + '/') ? r.continue() : (blocked++, r.abort())));
  await ctx.addInitScript({ content: REC });
  // Same helpers as bench.mjs: a shadow aware query and the one gold rule.
  await ctx.addInitScript(() => {
    window.__dq = (sel) => { const walk = (root) => { const f = root.querySelector(sel); if (f) return f; for (const el of root.querySelectorAll('*')) if (el.shadowRoot) { const r = walk(el.shadowRoot); if (r) return r; } return null; }; return walk(document); };
    const CONTROL = 'a[href],button,input,select,textarea,summary,[role],[tabindex],[onclick],[contenteditable="true"]';
    window.__goldPick = (g, els) => {
      if (!g) return -1;
      const exact = els.indexOf(g);
      if (exact >= 0) return exact;
      if (g.matches(CONTROL)) return -1;
      for (let a = g.parentNode ?? g.host; a; a = a.parentNode ?? a.host) { const i = els.indexOf(a); if (i >= 0) return i; }
      const inner = els.map((e, i) => [e, i]).filter(([e]) => e && e !== g && g.contains(e));
      if (inner.length === 1) { const gb = g.getBoundingClientRect(), eb = inner[0][0].getBoundingClientRect(); if (gb.width * gb.height > 0 && eb.width * eb.height >= 0.5 * gb.width * gb.height) return inner[0][1]; }
      return -1;
    };
  });
  const page = await ctx.newPage();
  const ARMS = [
    { key: 'before', lib: 'XOLD', goal: false, maxTokens: 800 },
    { key: 'after', lib: 'XNEW', goal: false, maxTokens: 800 },
    { key: 'afterGoal400', lib: 'XNEW', goal: true, maxTokens: 400 },
    { key: 'afterGoal800', lib: 'XNEW', goal: true, maxTokens: 800 },
  ];
  const out = { at: new Date().toISOString(), base: BASE, head: execSync('git rev-parse --short HEAD', { cwd: ROOT }).toString().trim(), viewport: '1280x800', arms: ARMS, pages: [], goals: [] };
  for (const file of [...new Set(goals.map((g) => g.page))]) {
    const pg = goals.filter((g) => g.page === file);
    const rec = { page: file };
    const hits = Object.fromEntries(pg.map((g) => [g.id, {}]));
    for (const arm of ARMS) {
      // One goal at a time for the goal arms (the snapshot depends on it); the others snapshot once.
      const runs = arm.goal ? pg : [null];
      for (const g of runs) {
        await page.goto(`${BASEURL}/${file}`, { waitUntil: 'load' });
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.addScriptTag({ content: arm.lib === 'XOLD' ? OLD : NEW });
        const r = await page.evaluate(({ lib, goal, maxTokens, gs }) => {
          const t = performance.now();
          const s = lib === 'XOLD' ? window.XOLD.takeSnapshot() : window.XNEW.takeSnapshot({ goal: goal ?? undefined, maxTokens });
          const ms = performance.now() - t;
          const ids = Object.keys(s.index), els = ids.map((id) => window[lib].elementFor(id));
          const got = {};
          for (const [gid, sels] of Object.entries(gs)) got[gid] = sels.some((q) => window.__goldPick(window.__dq(q), els) >= 0);
          return { text: s.text, elements: s.elements, omitted: s.omitted, ms, got, textLines: s.text.split('\n').filter((l) => l.startsWith('# ')).length };
        }, { lib: arm.lib, goal: g?.goal ?? null, maxTokens: arm.maxTokens, gs: Object.fromEntries((g ? [g] : pg).map((x) => [x.id, x.gold])) });
        const tokens = ntok(r.text);
        if (!g) Object.assign(rec, { [arm.key]: { tokens, elements: r.elements, omitted: r.omitted, ms: +r.ms.toFixed(2), textLines: r.textLines } });
        else (rec[arm.key] ??= { tokens: [], ms: [] }).tokens.push(tokens), rec[arm.key].ms.push(+r.ms.toFixed(2));
        for (const [gid, ok] of Object.entries(r.got)) hits[gid][arm.key] = ok;
      }
    }
    out.pages.push(rec);
    for (const g of pg) out.goals.push({ id: g.id, page: file, type: g.type, belowFold: !!g.below_fold, ...hits[g.id] });
    console.log(`${file}: before ${rec.before.tokens} tok (${rec.before.omitted} omitted), after ${rec.after.tokens} tok (${rec.after.omitted} omitted, ${rec.after.textLines} text lines)`);
  }
  out.blockedRequests = blocked;
  await browser.close();
  srv.close();
  fs.writeFileSync(path.join(OUT, 'compress-prod.json'), JSON.stringify(out, null, 1));
  const n = out.goals.length;
  for (const a of ARMS) console.log(`${a.key.padEnd(13)} gold listed ${out.goals.filter((g) => g[a.key]).length}/${n}`);
  console.log(`blocked requests ${blocked}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
