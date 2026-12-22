// SPDX-License-Identifier: Apache-2.0
// A throwaway Chrome for Testing with the built extension, the fixture pages and the local model server. Shared by the live evals.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import http from 'node:http';
import { chromium } from 'playwright-core';
import { ROOT, PORTS } from '../../scripts/lib/paths.mjs';
import { startModelServer } from '../../bridge/model-server.mjs';

const LOCK = '/tmp/m1-gpu.lock';
export const CFT = path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1217/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function gpuLock(owner) {
  for (let i = 0; i < 600; i++) {
    try { fs.mkdirSync(LOCK); fs.writeFileSync(path.join(LOCK, 'owner'), `${owner} ${process.pid}\n`); process.on('exit', () => fs.rmSync(LOCK, { recursive: true, force: true })); for (const s of ['SIGINT', 'SIGTERM', 'SIGALRM', 'SIGHUP']) process.on(s, () => process.exit(2)); return; } catch {
      // A lock of this suite whose process is gone is stale; any other owner is waited for.
      const m = (() => { try { return fs.readFileSync(path.join(LOCK, 'owner'), 'utf8').match(/^xarvis-live (\d+)$/m); } catch { return null; } })();
      if (m) try { process.kill(Number(m[1]), 0); } catch { fs.rmSync(LOCK, { recursive: true, force: true }); continue; }
      await sleep(1000);
    }
  }
  throw Error('GPU lock busy for 10 minutes');
}

export async function fixtureServer(port = PORTS.fixtures) {
  const s = http.createServer((req, res) => {
    const f = path.join(ROOT, 'eval/fixtures', path.basename((req.url ?? '/').split('?')[0]) || 'index.html');
    if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': f.endsWith('.html') ? 'text/html' : f.endsWith('.css') ? 'text/css' : 'text/javascript' }).end(fs.readFileSync(f));
  });
  await new Promise((r) => s.listen(port, '127.0.0.1', r));
  return s;
}

/** Chrome with the extension loaded, its worker, the side panel opened as a tab, and one page tab. */
export async function openExtension({ headless = false } = {}) {
  await gpuLock('xarvis-live');
  const EXT = path.join(ROOT, 'dist/extension');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-live-'));
  const model = await startModelServer({ port: PORTS.model });
  const fixtures = await fixtureServer();
  const ctx = await chromium.launchPersistentContext(profile, { executablePath: CFT, headless, viewport: { width: 1100, height: 820 }, ignoreDefaultArgs: ['--disable-extensions'], args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`] });
  const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker', { timeout: 20000 });
  const page = ctx.pages()[0] ?? await ctx.newPage();
  const panel = await ctx.newPage();
  await panel.setViewportSize({ width: 420, height: 820 });
  await panel.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel.html`);
  const close = async () => { await ctx.close().catch(() => {}); model.server.close(); fixtures.close(); fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 }); };
  return { ctx, sw, page, panel, close, FX: `http://127.0.0.1:${PORTS.fixtures}`, stats: model.stats };
}

export async function loadModel(panel, ms = 120000) {
  await panel.click('#load');
  await panel.waitForFunction(() => ['ready', 'error'].includes(document.getElementById('model').dataset.state), null, { timeout: ms });
  const st = await panel.evaluate(() => chrome.runtime.sendMessage({ to: 'offscreen', type: 'status' }));
  if (st.state !== 'ready') throw Error(`model: ${st.error}`);
  return st;
}
