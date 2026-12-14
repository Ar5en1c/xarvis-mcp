// SPDX-License-Identifier: Apache-2.0
// Shared live setup for suites that drive the real extension: Chrome for Testing (Playwright's build, never the
// user's Chrome) with a temp profile deleted on exit, the built extension, a Chrome net log, the model server on
// 127.0.0.1, the real MCP bridge as a child process spoken to over stdio, and pairing through the side panel's own
// field. The same steps as eval/run-e2e.mjs, which keeps its own copy so the verified E2E is not changed by this file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn, execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { chromium } from 'playwright-core';
import { ROOT, MODEL_DIR, MTP_FILE, MTP_SHA256, PORTS } from '../../scripts/lib/paths.mjs';
import { startModelServer } from '../../bridge/model-server.mjs';

export const CFT = process.env.XARVIS_CHROME ?? path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1217/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
export const EXT = path.join(ROOT, 'dist/extension');
export const OUT = path.join(ROOT, 'eval/out');
const LOCK = '/tmp/m1-gpu.lock'; // the GPU lock other lanes on this Mac use
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Model name from a weights folder: the youxai-* project above receipts/, else the folder name. */
export function modelNameOf(dir) {
  const m = dir.match(/(youxai-[a-z0-9-]+)\/receipts\/([^/]+)\//);
  return m ? `${m[1]}@${m[2]}` : path.basename(dir);
}

/**
 * Starts everything and returns handles. `static` is a list of { port, root, origin? } folders served read-only on
 * 127.0.0.1; their origins count as Xarvis (page) traffic in the net log split.
 */
export async function startLive({ label, statics = [], log }) {
  fs.mkdirSync(OUT, { recursive: true });
  if (!fs.existsSync(CFT)) throw Error(`Chrome for Testing not found at ${CFT}`);
  execSync('node scripts/build.mjs --minify', { cwd: ROOT, stdio: 'ignore' });
  const files = fs.readdirSync(EXT);
  const info = {
    build: {
      files: Object.fromEntries(files.map((f) => [f, fs.statSync(path.join(EXT, f)).size])), wasmFiles: files.filter((f) => f.endsWith('.wasm')).length,
      engineCommit: fs.readFileSync(path.join(ROOT, 'extension/vendor/youxai-webgpu/VENDORED.md'), 'utf8').match(/commit ([0-9a-f]{7,40})/)[1].slice(0, 7),
      gitHead: execSync('git rev-parse HEAD', { cwd: ROOT }).toString().trim(),
      gitDirty: execSync('git status --porcelain', { cwd: ROOT }).toString().trim().split('\n').filter(Boolean).length,
      gitDirtyFiles: execSync('git status --porcelain', { cwd: ROOT }).toString().split('\n').filter(Boolean),
      fileSha256: Object.fromEntries(files.map((f) => [f, crypto.createHash('sha256').update(fs.readFileSync(path.join(EXT, f))).digest('hex')])),
    },
    machine: { cpu: execSync('sysctl -n machdep.cpu.brand_string').toString().trim(), os: execSync('sw_vers -productVersion').toString().trim(), chrome: execSync(`"${CFT}" --version`).toString().trim(), node: process.version, power: execSync('pmset -g batt | head -1').toString().trim(), loadAverage: os.loadavg().map((x) => +x.toFixed(2)) },
    model: { dir: MODEL_DIR, name: modelNameOf(MODEL_DIR), mtp: MTP_FILE, mtpSha256: crypto.createHash('sha256').update(fs.readFileSync(MTP_FILE)).digest('hex') },
    mcp: {}, network: {},
  };
  if (info.model.mtpSha256 !== MTP_SHA256) throw Error('MTP drafter SHA-256 mismatch on disk');
  // The weights' own hash, streamed (about 1 GB), so the receipt names the exact file that was served.
  info.model.modelSha256 = await new Promise((res, rej) => { const h = crypto.createHash('sha256'); fs.createReadStream(path.join(MODEL_DIR, 'model.safetensors')).on('data', (d) => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej); });

  // GPU lock: a lock left by an earlier run of a Xarvis suite whose process is gone is stale; other owners are waited for.
  let lockHeld = false;
  for (let i = 0; !lockHeld; i++) {
    if (i >= 600) throw Error('GPU lock busy for 10 minutes');
    try { fs.mkdirSync(LOCK); lockHeld = true; fs.writeFileSync(path.join(LOCK, 'owner'), `xarvis-e2e ${process.pid}\n`); } catch {
      const owner = (() => { try { return fs.readFileSync(path.join(LOCK, 'owner'), 'utf8').trim(); } catch { return ''; } })();
      const m = owner.match(/^xarvis-e2e (\d+)$/);
      if (m && !(() => { try { process.kill(Number(m[1]), 0); return true; } catch { return false; } })()) { log('removing stale GPU lock of', owner); fs.rmSync(LOCK, { recursive: true, force: true }); continue; }
      if (i % 30 === 0) log('waiting for GPU lock', LOCK, owner); await sleep(1000);
    }
  }
  const unlock = () => { if (lockHeld) { lockHeld = false; fs.rmSync(LOCK, { recursive: true, force: true }); } };
  process.on('exit', unlock);

  const servers = [];
  for (const s of statics) {
    const root = path.resolve(s.root);
    const srv = http.createServer((req, res) => {
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '')) { res.writeHead(421).end(); return; }
      let rel; try { rel = decodeURIComponent((req.url ?? '/').split('?')[0]); } catch { res.writeHead(400).end(); return; }
      const f = path.resolve(root, '.' + rel);
      if (!f.startsWith(root + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404).end(); return; }
      const ext = path.extname(f);
      const type = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.woff': 'font/woff', '.ttf': 'font/ttf' }[ext] ?? 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': type }).end(fs.readFileSync(f));
    });
    await new Promise((r) => srv.listen(s.port, '127.0.0.1', r));
    servers.push(srv);
  }
  const model = await startModelServer({ port: PORTS.model });

  const TOKEN_FILE = path.join(OUT, `${label}-bridge-token`);
  fs.writeFileSync(TOKEN_FILE, crypto.randomBytes(24).toString('hex') + '\n', { mode: 0o600 });
  const bridge = spawn(process.execPath, [path.join(ROOT, 'bridge/mcp-server.mjs')], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, XARVIS_TOKEN_FILE: TOKEN_FILE } });
  const bridgeLog = [];
  bridge.stderr.on('data', (d) => bridgeLog.push(String(d).trim()));
  const pendingRpc = new Map();
  let rpcId = 0, bridgeExit = null;
  readline.createInterface({ input: bridge.stdout }).on('line', (l) => { const m = JSON.parse(l); pendingRpc.get(m.id)?.(m); pendingRpc.delete(m.id); });
  const rpc = (method, params) => new Promise((res, rej) => {
    if (bridgeExit) { rej(Error(bridgeExit)); return; }
    const id = ++rpcId; pendingRpc.set(id, res); bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  bridge.on('exit', (code) => {
    bridgeExit = `the MCP bridge exited (code ${code})`;
    for (const [id, res] of pendingRpc) { res({ id, error: { message: bridgeExit } }); pendingRpc.delete(id); }
  });
  process.on('exit', () => bridge.kill());
  async function tool(name, args = {}) {
    const r = await rpc('tools/call', { name, arguments: args });
    if (r.error) throw Error(`${name}: ${r.error.message}`);
    const text = r.result?.content?.[0]?.text ?? '';
    if (r.result?.isError) throw Error(`${name}: ${text}`);
    try { return JSON.parse(text); } catch { return text; }
  }

  const NETLOG = path.join(OUT, `${label}.netlog.json`);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-cft-'));
  let ctx;
  async function cleanup() {
    try { await ctx?.close(); } catch { /* closed */ }
    fs.rmSync(profile, { recursive: true, force: true });
    bridge.kill(); for (const s of servers) s.close(); model.server.close(); unlock();
    fs.rmSync(TOKEN_FILE, { force: true });
    info.profileDeleted = !fs.existsSync(profile);
    info.modelServer = { requests: model.stats.requests, bytes: model.stats.bytes };
    info.bridgeLog = bridgeLog.slice(-40);
  }
  process.on('SIGINT', async () => { await cleanup(); process.exit(2); });

  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: `xarvis-${label}`, version: '1' } });
  bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  info.mcp.initialize = init.result?.serverInfo;
  info.mcp.tools = (await rpc('tools/list')).result?.tools?.map((t) => t.name);

  // Same flags as eval/run-e2e.mjs: Chrome's own Google services are switched off or pointed at a closed port.
  const pwSwitches = createRequire(import.meta.url)(path.join(ROOT, 'node_modules/playwright-core/lib/server/chromium/chromiumSwitches.js')).chromiumSwitches(false);
  const pwDisable = pwSwitches.find((a) => a.startsWith('--disable-features='));
  const quiet = ['AutofillServerCommunication', 'NetworkTimeServiceQuerying', 'PreconnectToSearch', 'NetworkServicePrediction', 'OptimizationGuideModelDownloading', 'OptimizationHintsFetching', 'InterestFeedContentSuggestions', 'MediaRouter'];
  const DEAD = 'http://127.0.0.1:9';
  const launchArgs = [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--log-net-log=${NETLOG}`, '--net-log-capture-mode=Default',
    `${pwDisable},${quiet.join(',')}`, `--gcm-checkin-url=${DEAD}/checkin`, `--gcm-registration-url=${DEAD}/register`, `--gcm-mcs-endpoint=${DEAD}`,
    `--gaia-url=${DEAD}`, `--google-base-url=${DEAD}`, '--no-pings', '--disable-domain-reliability', '--dns-prefetch-disable'];
  info.machine.launchArgs = launchArgs;
  // Secure DNS off in the throwaway profile: on a network whose resolver advertises DNS over HTTPS, Chrome's automatic
  // mode otherwise probes that resolver (a browser request, not Xarvis). Local State is the browser wide pref file.
  fs.writeFileSync(path.join(profile, 'Local State'), JSON.stringify({ dns_over_https: { mode: 'off' } }));
  info.machine.localState = { dns_over_https: { mode: 'off' } };
  ctx = await chromium.launchPersistentContext(profile, { executablePath: CFT, headless: false, viewport: { width: 1100, height: 820 }, ignoreDefaultArgs: ['--disable-extensions', pwDisable], args: launchArgs });
  const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker', { timeout: 20000 });
  const extId = new URL(sw.url()).host;
  const pinned = JSON.parse(fs.readFileSync(path.join(ROOT, 'bridge/extension-id.json'), 'utf8')).extensionId;
  info.extensionId = extId;
  if (extId !== pinned) throw Error(`extension id ${extId} != pinned ${pinned}`);

  const panel = await ctx.newPage();
  await panel.setViewportSize({ width: 420, height: 820 });
  await panel.goto(`chrome-extension://${extId}/sidepanel.html`);
  const page = ctx.pages()[0] === panel ? await ctx.newPage() : ctx.pages()[0];
  info.lifecycle = [];
  const note = (what) => { info.lifecycle.push({ at: Date.now(), what }); log('lifecycle:', what); };
  page.on('crash', () => note('task tab renderer crashed'));
  page.on('close', () => note('task tab closed'));
  panel.on('crash', () => note('panel renderer crashed'));
  panel.on('close', () => note('panel closed'));
  ctx.on('close', () => note('browser context closed'));
  await sleep(1500);
  await panel.click('.pair summary');
  await panel.fill('#bridgeToken', fs.readFileSync(TOKEN_FILE, 'utf8').trim());
  await panel.click('#pair');
  info.mcp.statusAfterPairing = await tool('xarvis_status', {});
  info.network.cspProbe = await panel.evaluate(async () => { try { await fetch('https://example.com/'); return 'fetch succeeded'; } catch (e) { return `blocked: ${e.message}`; } });

  /** Merge into the extension's stored settings (the bridge token is kept). */
  const setSettings = (patch) => panel.evaluate(async (p) => { const s = await chrome.storage.local.get('settings'); await chrome.storage.local.set({ settings: { ...(s.settings ?? {}), ...p } }); }, patch);

  /** Every URL request and DNS lookup in the net log, split by initiator (Xarvis pages and extension vs the browser). */
  function readNetlog() {
    const out = {};
    try {
      let raw = fs.readFileSync(NETLOG, 'utf8').trim();
      if (!raw.endsWith('}')) raw = raw.replace(/,\s*$/, '') + ']}';
      const nl = JSON.parse(raw);
      const T = Object.fromEntries(Object.entries(nl.constants.logEventTypes).map(([k, v]) => [v, k]));
      const loop = (h) => ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(h);
      const origins = new Set([`chrome-extension://${extId}`, ...statics.map((s) => `http://127.0.0.1:${s.port}`)]);
      const requests = [], dns = new Map();
      for (const ev of nl.events ?? []) {
        const t = T[ev.type], p = ev.params ?? {};
        if (t === 'URL_REQUEST_START_JOB' && typeof p.url === 'string') {
          let u; try { u = new URL(p.url); } catch { continue; }
          if (!/^(https?|wss?):$/.test(u.protocol)) continue;
          requests.push({ host: u.hostname, path: u.pathname.slice(0, 60), initiator: p.initiator ?? '(none)', method: p.method });
        }
        if (/^HOST_RESOLVER/.test(t ?? '') && typeof p.host === 'string') {
          const h = p.host.replace(/^[a-z]+:\/\//, '').replace(/:\d+$/, '');
          if (!loop(h)) dns.set(h, (dns.get(h) ?? 0) + 1);
        }
      }
      const remote = requests.filter((r) => !loop(r.host));
      const byXarvis = (r) => origins.has(r.initiator) || r.initiator.startsWith('chrome-extension://');
      Object.assign(out, {
        events: nl.events?.length ?? 0, urlRequests: requests.length, loopbackRequests: requests.length - remote.length,
        xarvisRequests: requests.filter(byXarvis).length, xarvisNonLoopback: remote.filter(byXarvis), browserNonLoopback: remote.filter((r) => !byXarvis(r)),
        dnsNonLoopback: [...dns].map(([host, count]) => ({ host, count })), netlogBytes: fs.statSync(NETLOG).size,
      });
    } catch (e) { out.error = `net log unreadable: ${e.message}`; }
    return out;
  }

  return { info, ctx, panel, page, tool, rpc, model, setSettings, cleanup, readNetlog, profile };
}
