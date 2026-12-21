#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// --mode auto, end to end, the way npx xarvis-mcp starts it (no flags). Four cases:
//   1. never paired (no token file): CDP mode at once
//   2. paired, but port 17890 is taken: CDP mode at once
//   3. paired, and the paired extension connects: extension mode, a snapshot of the tab in that Chrome
//   4. paired, no extension connects: CDP mode after the 35 s wait
// Every browser here is Chrome for Testing with a throwaway profile (XARVIS_CHROME is set for the server, so auto's
// CDP fallback cannot pick another Chrome). Pages come from 127.0.0.1. Port 17890 must be free (case 3 needs it: the
// extension's bridge URL is fixed).
//
//   node eval/auto-mode.mjs
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import { execSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { ROOT } from '../scripts/lib/paths.mjs';
import { CFT, EXT, OUT, sleep } from './lib/live.mjs';
import { connectMcp } from './lib/mcp-client.mjs';

const CLI = path.join(ROOT, 'bridge/cli.mjs');
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`); };
const portFree = (port) => new Promise((r) => { const s = net.createServer().once('error', () => r(false)).once('listening', () => s.close(() => r(true))); s.listen(port, '127.0.0.1'); });

if (!fs.existsSync(CFT)) { console.error(`Chrome for Testing not found at ${CFT}`); process.exit(1); }
if (!fs.existsSync(path.join(EXT, 'manifest.json'))) { console.error('dist/extension is missing: run npm run build first'); process.exit(1); }
if (!await portFree(17890)) { console.error('port 17890 is in use (another Xarvis bridge?); stop it first'); process.exit(1); }

const FIX = path.join(ROOT, 'eval/shootout/fixtures');
const srv = http.createServer((req, res) => {
  const f = path.join(FIX, path.basename((req.url ?? '/').split('?')[0]));
  if (!fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': 'text/html' }).end(fs.readFileSync(f));
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${srv.address().port}`;
const PAGE = `${BASE}/injection.html`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-auto-'));
const tokenFile = path.join(tmp, 'bridge-token');
const env = (extra = {}) => ({ ...process.env, XARVIS_CHROME: CFT, XARVIS_TOKEN_FILE: tokenFile, ...extra });
const start = (e) => connectMcp(process.execPath, [CLI], { env: e, clientName: 'xarvis-auto-mode' });
const said = (c, re) => c.stderr.some((l) => re.test(l));
const statusOf = async (c) => { const r = await c.tool('xarvis_status', {}); return r.json ?? r.text; };

const t0 = Date.now();
try {
  // 1. never paired
  {
    fs.rmSync(tokenFile, { force: true });
    const c = await start(env());
    const st = await statusOf(c);
    const nav = await c.tool('xarvis_navigate', { url: PAGE });
    const snap = await c.tool('xarvis_snapshot', {});
    check('never paired: CDP mode at once', said(c, /CDP mode \(auto, the extension was never paired/) && st?.mode === 'cdp', `mode ${st?.mode}`);
    check('never paired: navigate and snapshot work', nav.ok && /Your account/.test(snap.json?.text ?? ''), `${snap.json?.elements ?? '?'} elements`);
    const exit = await c.close();
    check('never paired: clean exit', exit.code === 0, JSON.stringify(exit));
  }

  // 2. paired, port taken
  fs.writeFileSync(tokenFile, 'a'.repeat(48) + '\n', { mode: 0o600 });
  {
    const blocker = net.createServer();
    await new Promise((r) => blocker.listen(17890, '127.0.0.1', r));
    const c = await start(env());
    const st = await statusOf(c);
    check('paired, port 17890 taken: CDP mode at once', said(c, /CDP mode \(auto, port 17890 is in use/) && st?.mode === 'cdp', `mode ${st?.mode}`);
    await c.close();
    await new Promise((r) => blocker.close(r));
  }

  // 3. paired, the extension connects
  {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-auto-cft-'));
    const c = await start(env());
    let ctx;
    try {
      ctx = await chromium.launchPersistentContext(profile, { executablePath: CFT, headless: false, viewport: { width: 1100, height: 820 },
        ignoreDefaultArgs: ['--disable-extensions'], args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`] });
      const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker', { timeout: 20000 });
      const extId = new URL(sw.url()).host;
      const panel = await ctx.newPage();
      await panel.goto(`chrome-extension://${extId}/sidepanel.html`);
      const page = ctx.pages()[0] === panel ? await ctx.newPage() : ctx.pages()[0];
      await sleep(1500);
      await panel.click('.pair summary');
      await panel.fill('#bridgeToken', fs.readFileSync(tokenFile, 'utf8').trim());
      await panel.click('#pair');
      await page.goto(PAGE);
      await page.bringToFront();
      const ta = Date.now();
      const st = await statusOf(c);
      const waited = Date.now() - ta;
      check('paired, extension connects: extension mode', said(c, /auto: the paired extension connected, extension mode/), `first call answered in ${waited} ms`);
      const snap = await c.tool('xarvis_snapshot', { tab: BASE });
      check('paired, extension connects: snapshot comes from the tab in that Chrome', snap.ok && /Your account/.test(snap.json?.text ?? snap.text), snap.ok ? `${snap.json?.elements ?? '?'} elements` : snap.text.slice(0, 120));
      const nav = await c.tool('xarvis_navigate', { url: PAGE });
      check('paired, extension connects: xarvis_navigate is refused (the user drives their own Chrome)', !nav.ok && /works in CDP mode/.test(nav.text), nav.text.slice(0, 100));
      check('paired, extension connects: status reached the extension', !!st && st?.mode !== 'cdp', typeof st === 'object' ? `keys ${Object.keys(st).slice(0, 6).join(',')}` : String(st).slice(0, 80));
    } finally {
      await ctx?.close().catch(() => {});
      fs.rmSync(profile, { recursive: true, force: true });
      await c.close();
    }
  }

  // 4. paired, no extension
  {
    const c = await start(env());
    const ta = Date.now();
    const st = await statusOf(c);
    const waited = Date.now() - ta;
    check('paired, no extension: CDP mode after the 35 s wait', said(c, /auto: no extension connected in 35 s, CDP mode/) && st?.mode === 'cdp' && waited >= 35000, `first call answered in ${waited} ms`);
    const nav = await c.tool('xarvis_navigate', { url: PAGE });
    const snap = await c.tool('xarvis_snapshot', {});
    check('paired, no extension: navigate and snapshot work after the fallback', nav.ok && /Your account/.test(snap.json?.text ?? ''));
    const exit = await c.close();
    check('paired, no extension: clean exit', exit.code === 0, JSON.stringify(exit));
  }
} finally {
  srv.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

const pass = results.filter((r) => r.ok).length;
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'auto-mode.json'), JSON.stringify({ at: new Date().toISOString(), gitHead: execSync('git rev-parse HEAD', { cwd: ROOT }).toString().trim(),
  gitDirty: execSync('git status --porcelain', { cwd: ROOT }).toString().split('\n').filter(Boolean).length, chrome: CFT, results, seconds: Math.round((Date.now() - t0) / 1000) }, null, 1));
console.log(`${pass}/${results.length} auto mode checks pass  ${Math.round((Date.now() - t0) / 1000)} s`);
process.exit(pass === results.length ? 0 : 1);
