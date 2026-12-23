#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// xarvis-mcp: one MCP server (stdio), two ways to reach a browser.
//   --mode cdp        start a Chrome for Testing with a temp profile and drive it (no extension, no pairing)
//   --mode extension  drive the user's own Chrome through the paired Xarvis extension (WebSocket on 127.0.0.1)
//   --mode auto       extension if it was paired on this machine and connects in time, else cdp (default)
// Both modes expose the same tools and page code. Destructive steps always wait for a human: in the side panel in
// extension mode, as an MCP approval prompt (elicitation) in CDP mode, refused when the client cannot ask.
import fs from 'node:fs';
import net from 'node:net';
import { TOOLS, TOKEN_FILE, VERSION, bridgeToken, createBridge, serveMcp } from './mcp-server.mjs';
import { CDP_INSTRUCTIONS, NO_BROWSER, cdpServer, cdpTools, createCdpDriver } from './drivers/cdp.mjs';
import { resolveFirewallConfig, wrapExtensionCall } from './firewall/extension-wrapper.mjs';

const HELP = `xarvis-mcp ${VERSION}: compact, goal aware browser snapshots and gated actions over MCP (stdio).

  --mode auto|cdp|extension   default auto: extension if paired on this machine and it connects within 35 s, else cdp
  --firewall balanced|surgical|read-only|strict-intent|off
                              default balanced: zero-LLM 3-layer Intent Firewall (read-only lock, page-commanded
                              target tripwire, injection taint escalation, destructive and upload gate)
  --read-only                 server-side read-only lock (same as XARVIS_READ_ONLY=1 or --firewall read-only):
                              escalates every state-changing action regardless of what goal the agent sends
  --headless                  cdp: no browser window
  --executable-path <path>    cdp: the Chrome to launch (default: XARVIS_CHROME, then playwright-core's Chrome for Testing)
  --user-data-dir <dir>       cdp: keep this profile (default: a temp profile deleted on exit)
  --cdp-url <ws or http url>  cdp: attach to a browser you started with remote debugging (loopback addresses only)
  --viewport <W>x<H>          cdp: page size, default 1280x800
  --upload-dir <folder>       cdp: files may be uploaded from here only, and each one needs your approval (repeat for more;
                              default: the folder xarvis-mcp starts in, off if that is your home folder or above)
  --loopback-only             cdp: the browser may only load 127.0.0.1, localhost or ::1 (for tests)
  --print-token               print the extension pairing token and exit
  --version, --help

Snapshots go only to the MCP client that asked. If that client is a cloud model, the snapshot reaches that provider.`;

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const hasFlag = (n) => argv.some((a) => a === n || a.startsWith(`${n}=`));
const opt = (n) => {
  let out;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === n && i + 1 < argv.length) out = argv[++i];
    else if (a.startsWith(`${n}=`)) out = a.slice(n.length + 1);
  }
  return out;
};
const opts = (n) => {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === n && i + 1 < argv.length) out.push(argv[++i]);
    else if (a.startsWith(`${n}=`)) out.push(a.slice(n.length + 1));
  }
  return out;
};
const say = (m) => process.stderr.write(`[xarvis] ${m}\n`);

if (flag('--help') || flag('-h')) { process.stdout.write(HELP + '\n'); process.exit(0); }
if (flag('--version')) { process.stdout.write(VERSION + '\n'); process.exit(0); }
if (flag('--print-token')) { process.stdout.write(bridgeToken() + '\n'); process.exit(0); }

const mode = opt('--mode') ?? 'auto';
if (!['auto', 'cdp', 'extension'].includes(mode)) { say(`unknown --mode ${mode} (auto, cdp or extension)`); process.exit(2); }
let firewall, readOnly;
try {
  ({ firewall, readOnly } = resolveFirewallConfig({ firewallArg: opt('--firewall'), argv, env: process.env }));
} catch (e) {
  say(e.message);
  process.exit(2);
}
const vp = (opt('--viewport') ?? '1280x800').match(/^(\d+)x(\d+)$/);
if (!vp) { say('--viewport takes WIDTHxHEIGHT, for example 1280x800'); process.exit(2); }
const cdpOpts = { executablePath: opt('--executable-path'), headless: flag('--headless'), userDataDir: opt('--user-data-dir'), cdpUrl: opt('--cdp-url'),
  viewport: { width: Number(vp[1]), height: Number(vp[2]) }, loopbackOnly: flag('--loopback-only'), uploadDirs: opts('--upload-dir'), firewall, readOnly, log: say };
const PORT = Number(process.env.XARVIS_BRIDGE_PORT ?? 17890);
// Flags that only mean something for a browser this server starts or attaches to: with any of them, auto means cdp.
const CDP_FLAGS = ['--headless', '--executable-path', '--user-data-dir', '--cdp-url', '--viewport', '--loopback-only', '--upload-dir'].filter(hasFlag);
if (mode === 'extension' && CDP_FLAGS.length) { say(`${CDP_FLAGS.join(', ')} only apply to --mode cdp`); process.exit(2); }

let driver = null;      // the CDP driver, once started
let starting = null;    // its start, while Chrome launches
let extBridge = null;   // the extension bridge, when listening
let closing = false;
/** Close the browser (and its temp profile) and the bridge, then exit. Safe to call at any point, also mid start. */
async function shutdown(code) {
  if (closing) return;
  closing = true;
  const t = setTimeout(() => process.exit(code), 20_000); t.unref();
  try {
    const d = driver ?? (starting && await starting.catch(() => null));
    if (d) { const r = await d.close(); if (r.profileDeleted === false) say('the temp profile could not be deleted'); }
    if (extBridge) await extBridge.close().catch(() => {});
  } finally { process.stdout.write('', () => process.exit(code)); }
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => shutdown(130));
process.on('uncaughtException', (e) => { say(`fatal: ${e?.stack ?? e}`); shutdown(1); });
process.on('unhandledRejection', (e) => { say(`fatal: ${e?.stack ?? e}`); shutdown(1); });

const portFree = (port) => new Promise((r) => { const s = net.createServer().once('error', () => r(false)).once('listening', () => s.close(() => r(true))); s.listen(port, '127.0.0.1'); });

async function startCdp(why) {
  try {
    starting = createCdpDriver(cdpOpts);
    const d = await starting;
    if (closing) { await d.close(); return d; }
    say(`CDP mode (${why}): Chrome ${d.version}, ${cdpOpts.headless ? 'headless' : 'windowed'}, ${cdpOpts.userDataDir ? `profile ${cdpOpts.userDataDir}` : 'temp profile deleted on exit'}${cdpOpts.loopbackOnly ? ', loopback only' : ''}, firewall ${firewall}`);
    return d;
  } catch (e) {
    if (e.code === 'NO_BROWSER') { process.stderr.write(NO_BROWSER + '\n'); process.exit(3); }
    throw e;
  }
}

let server;

if (mode === 'cdp') {
  driver = await startCdp('--mode cdp');
  server = cdpServer(driver, TOOLS);
} else if (mode === 'extension' || (mode === 'auto' && !CDP_FLAGS.length && fs.existsSync(TOKEN_FILE) && await portFree(PORT))) {
  extBridge = createBridge({ port: PORT });
  try { await extBridge.ready; } catch (e) { say(`cannot listen on 127.0.0.1:${PORT}: ${e.message}. Is another Xarvis bridge running?`); process.exit(1); }
  say(`bridge listening on ws://127.0.0.1:${PORT}`);
  const extCall = wrapExtensionCall(extBridge, { firewall, readOnly });
  if (mode === 'extension') {
    say(`extension mode (--mode extension), firewall ${firewall}`);
    server = { callTool: (n, a, ctx) => extCall(n, a, ctx) };
  } else {
    // auto with a pairing token: the extension tries the bridge on a 30 s alarm, so give it up to 35 s on the first
    // call, then fall back to CDP for the rest of the session. The tool list is CDP's (a superset).
    let chosen = null;
    const choose = async () => {
      if (chosen) return chosen;
      chosen = (async () => {
        const t0 = Date.now();
        while (!extBridge.connected() && Date.now() - t0 < 35_000) await new Promise((r) => setTimeout(r, 250));
        if (extBridge.connected()) { say('auto: the paired extension connected, extension mode'); return 'extension'; }
        say('auto: no extension connected in 35 s, CDP mode');
        await extBridge.close();
        driver = await startCdp('auto, no extension');
        return 'cdp';
      })();
      return chosen;
    };
    server = { tools: cdpTools(TOOLS), instructions: CDP_INSTRUCTIONS,
      callTool: async (n, a, ctx) => {
        const m = await choose();
        if (m === 'cdp') return driver.callTool(n, a, ctx);
        if (n === 'xarvis_navigate' || n === 'xarvis_tabs') throw Error(`${n} works in CDP mode; in extension mode open the page in your own Chrome`);
        return extCall(n, a, ctx);
      } };
  }
} else {
  driver = await startCdp(CDP_FLAGS.length ? `auto, ${CDP_FLAGS.join(', ')} given` : fs.existsSync(TOKEN_FILE) ? `auto, port ${PORT} is in use (another Xarvis bridge?)` : 'auto, the extension was never paired on this machine');
  server = cdpServer(driver, TOOLS);
}

const rl = serveMcp(server);
// The MCP client owns this process: when it closes stdin, every open approval prompt is declined at once (serveMcp),
// the calls already asked are answered (up to 60 s), then the browser and its temp profile go, and the process exits.
rl.on('close', async () => {
  let timer;
  await Promise.race([rl.idle(), new Promise((r) => { timer = setTimeout(r, 60_000); timer.unref(); })]);
  clearTimeout(timer);
  await shutdown(0);
});
