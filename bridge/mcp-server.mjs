#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Xarvis local agent bridge. An MCP server over stdio (for Claude Code, Codex, or any MCP client) that drives
// the Xarvis extension through a WebSocket on 127.0.0.1. The extension connects to us; only its own
// chrome-extension:// origin is accepted. Destructive steps still wait for the human in the side panel:
// nothing on this side can approve them. When run directly, the Intent Firewall is active by default.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// In the repo this file sits in bridge/ under the root package.json; in the xarvis-mcp package it is bundled into
// cli.mjs next to that package's own package.json and extension-id.json.
const PKG = JSON.parse(fs.readFileSync([path.join(HERE, 'package.json'), path.join(HERE, '../package.json')].find((f) => fs.existsSync(f)), 'utf8'));
const PINNED = JSON.parse(fs.readFileSync(path.join(HERE, 'extension-id.json'), 'utf8')).origin;
export const VERSION = PKG.version;
export const TOKEN_FILE = process.env.XARVIS_TOKEN_FILE ?? path.join(os.homedir(), '.xarvis', 'bridge-token');

/** The pairing secret shared with the extension (pasted once into the side panel). Created on first use, mode 0600. */
export function bridgeToken(file = TOKEN_FILE) {
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, crypto.randomBytes(24).toString('hex') + '\n', { mode: 0o600 });
  }
  return fs.readFileSync(file, 'utf8').trim();
}
export const proofOf = (token, label, nonce) => crypto.createHmac('sha256', token).update(`${label}:${nonce}`).digest('hex');

export const TOOLS = [
  {
    name: 'xarvis_snapshot',
    description: 'Compact text snapshot of a browser tab (xarvis.dom_action.v1): numbered interactive elements like [e3] button label="Submit" risk="destructive", headings, and short blocks of visible page text (# lines). With a goal, a page that does not fit the budget keeps what matches the goal best. 800 tokens unless maxTokens says otherwise. No screenshot leaves the machine.',
    inputSchema: { type: 'object', properties: { tab: { type: 'string', description: 'Substring of the tab URL. Default: the last active web tab.' }, goal: { type: 'string', description: 'What you are about to do on the page, in plain words (optional).' }, maxTokens: { type: 'integer', minimum: 200, maximum: 4000, description: 'Token budget, default 800.' } }, additionalProperties: false },
  },
  {
    name: 'xarvis_act',
    description: 'Run one action on the tab, checked against its latest snapshot. action is a contract v1 object: {"thought","action":"click|fill|select|check|scroll|extract|ask_user|done","target":"e12"|null,"value","requires_approval"}. Clicks on destructive elements (submit, pay, delete, send, post, ...) wait for the human to approve in the Xarvis side panel; this tool cannot approve them.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'object', description: 'Contract v1 action object.' },
        tab: { type: 'string' },
      },
      required: ['action'], additionalProperties: false,
    },
  },
  {
    name: 'xarvis_run_local_task',
    description: 'Hand a whole natural language task to the local model in the browser (Qwen3.5 2B on WebGPU, no cloud tokens). It loops snapshot, plan, verify, act until done, ask_user, or a limit. Destructive steps wait for human approval in the side panel.',
    inputSchema: { type: 'object', properties: { task: { type: 'string' }, maxSteps: { type: 'integer', minimum: 1, maximum: 40 }, tab: { type: 'string' } }, required: ['task'], additionalProperties: false },
  },
  {
    name: 'xarvis_extract',
    description: 'Extract a table from the tab as JSON rows, by code (no model). target is a table id from the latest snapshot, or omit it for the first visible table.',
    inputSchema: { type: 'object', properties: { target: { type: 'string' }, tab: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'xarvis_status',
    description: 'Extension, model and tab status. load: true loads the local model; unload: true frees it from the GPU first (the files stay cached in OPFS).',
    inputSchema: { type: 'object', properties: { load: { type: 'boolean' }, unload: { type: 'boolean' }, tab: { type: 'string' } }, additionalProperties: false },
  },
];

const METHOD = { xarvis_snapshot: 'snapshot', xarvis_act: 'act', xarvis_run_local_task: 'run_task', xarvis_extract: 'extract', xarvis_status: 'status' };

export function createBridge({ token = bridgeToken(), port = 17890, allowOrigins = [PINNED, ...(process.env.XARVIS_ALLOW_ORIGIN ? process.env.XARVIS_ALLOW_ORIGIN.split(',') : [])], log = (m) => process.stderr.write(`[xarvis] ${m}\n`) } = {}) {
  let ext = null;
  let nextId = 1;
  const waiting = new Map();
  const events = [];
  const connectWaiters = new Set();
  const wss = new WebSocketServer({
    host: '127.0.0.1', port, maxPayload: 8 << 20,
    verifyClient: ({ origin }) => {
      const ok = allowOrigins.includes(origin);
      if (!ok) log(`refused WebSocket from origin ${origin}`);
      return ok;
    },
  });
  const ready = new Promise((resolve, reject) => { wss.once('listening', resolve); wss.once('error', reject); });
  wss.on('connection', (sock) => {
    // Mutual challenge: the extension proves it holds the pairing token, then we prove it back. Until then the socket gets nothing.
    const challenge = crypto.randomBytes(16).toString('hex');
    let authed = false;
    sock.send(JSON.stringify({ challenge }));
    const timer = setTimeout(() => { if (!authed) sock.close(4001, 'pairing timeout'); }, 10_000);
    sock.on('message', (data) => {
      let m; try { m = JSON.parse(String(data)); } catch { return; }
      if (!authed) {
        const want = Buffer.from(proofOf(token, 'xarvis-ext', challenge));
        const got = Buffer.from(String(m.proof ?? ''));
        if (m.hello !== 'xarvis-extension' || typeof m.nonce !== 'string' || got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
          log('refused an extension connection: wrong pairing token (paste the token from ' + TOKEN_FILE + ' into the side panel)');
          sock.close(4003, 'bad pairing'); return;
        }
        authed = true; clearTimeout(timer);
        sock.send(JSON.stringify({ proof: proofOf(token, 'xarvis-bridge', m.nonce) }));
        if (ext) try { ext.close(); } catch { /* old socket */ }
        ext = sock;
        log('extension connected and paired');
        for (const w of connectWaiters) w();
        connectWaiters.clear();
        return;
      }
      if (m.event) { events.push(m.event); if (events.length > 200) events.shift(); return; }
      if (typeof m.id === 'number' && waiting.has(m.id)) {
        const w = waiting.get(m.id); waiting.delete(m.id);
        if (m.error) w.reject(new Error(m.error)); else w.resolve(m.result);
      }
    });
    sock.on('close', () => {
      if (ext === sock) { ext = null; log('extension disconnected'); }
      // Only calls sent on this socket are lost; a newer socket keeps its own.
      for (const [id, w] of waiting) if (w.sock === sock) { w.reject(new Error('extension disconnected')); waiting.delete(id); }
    });
  });

  async function waitForExtension(ms) {
    if (ext) return;
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => { connectWaiters.delete(done); reject(new Error('the Xarvis extension is not connected (load it in Chrome and pair it once: paste the output of `node bridge/mcp-server.mjs --print-token` into the side panel; it connects to ws://127.0.0.1:17890 within 30 s)')); }, ms);
      const done = () => { clearTimeout(t); resolve(); };
      connectWaiters.add(done);
    });
  }

  async function call(method, params = {}, { connectMs = 35_000 } = {}) {
    await waitForExtension(connectMs);
    const id = nextId++;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject, sock: ext });
      ext.send(JSON.stringify({ id, method, params }));
    });
  }

  async function callTool(name, args = {}) {
    const method = METHOD[name];
    if (!method) throw new Error(`unknown tool ${name}`);
    if (name === 'xarvis_status' && args.unload) await call('unload_model', {});
    if (name === 'xarvis_status' && args.load) await call('load_model', {});
    const params = { ...args };
    delete params.load; delete params.unload;
    return call(method, params);
  }

  return { ready, call, callTool, events, close: () => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }), connected: () => !!ext };
}

/** How long a human gets to answer an approval prompt before it counts as declined. */
export const ELICIT_TIMEOUT_MS = Number(process.env.XARVIS_ELICIT_TIMEOUT_MS ?? 10 * 60_000);

/**
 * Minimal MCP (JSON-RPC 2.0 over newline delimited stdio), both directions. The client calls tools; the server can ask
 * the client (elicitation/create, MCP 2025-06-18) to show the human an approval prompt, but only when the client
 * declared the elicitation capability at initialize. A prompt that is not answered in time, or is still open when
 * stdin closes, counts as declined.
 *
 * bridge: { callTool(name, args, { elicit }), tools?, instructions? }. elicit is undefined when the client cannot ask.
 */
export function serveMcp(bridge, input = process.stdin, output = process.stdout, { elicitTimeoutMs = ELICIT_TIMEOUT_MS } = {}) {
  const send = (m) => output.write(JSON.stringify(m) + '\n');
  const rl = readline.createInterface({ input });
  const inflight = new Set();
  /** Server initiated requests waiting for the client: id -> resolve. */
  const asked = new Map();
  let nextAsk = 1;
  let clientCaps = {};
  let closed = false;
  /** Resolves once every request read so far has been answered. */
  rl.idle = () => Promise.allSettled([...inflight]);
  rl.on('line', (line) => { const p = handle(line).catch(() => {}); inflight.add(p); p.finally(() => inflight.delete(p)); });
  rl.on('close', () => {
    closed = true;
    // Nobody is left to answer: every open prompt is declined now, never approved.
    for (const [id, done] of asked) { asked.delete(id); done({ action: 'cancel', reason: 'the MCP client closed the connection' }); }
  });

  /** Ask the client; resolves with its result, or { action: 'cancel' } on error, timeout or close. Never rejects. */
  function ask(method, params, timeoutMs) {
    if (closed) return Promise.resolve({ action: 'cancel', reason: 'the MCP client closed the connection' });
    const id = `xarvis-${nextAsk++}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { if (asked.delete(id)) resolve({ action: 'cancel', reason: `no answer in ${Math.round(timeoutMs / 1000)} s` }); }, timeoutMs);
      timer.unref?.();
      asked.set(id, (r) => { clearTimeout(timer); resolve(r); });
      send({ jsonrpc: '2.0', id, method, params });
    });
  }
  const canElicit = () => !!clientCaps && typeof clientCaps === 'object' && !!clientCaps.elicitation && typeof clientCaps.elicitation === 'object';
  const elicit = (params) => ask('elicitation/create', params, elicitTimeoutMs);

  async function handle(line) {
    if (!line.trim()) return;
    let msg; try { msg = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) { send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } }); return; }
    const { id, method, params } = msg;
    // A response to one of our own requests.
    if (method === undefined && id !== undefined && asked.has(id)) {
      const done = asked.get(id); asked.delete(id);
      done(msg.error ? { action: 'cancel', reason: `client error: ${msg.error.message ?? 'unknown'}` } : (msg.result ?? { action: 'cancel' }));
      return;
    }
    const reply = (result) => { if (id !== undefined) send({ jsonrpc: '2.0', id, result }); };
    const fail = (code, message) => { if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code, message } }); };
    try {
      if (method === 'initialize') {
        clientCaps = params?.capabilities && typeof params.capabilities === 'object' ? params.capabilities : {};
        reply({ protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'xarvis', version: PKG.version },
          instructions: bridge.instructions ?? 'Xarvis drives the user\'s browser through a local extension. Snapshots are compact text, the planning model runs locally on WebGPU, and destructive clicks always wait for the human.' });
      } else if (method === 'notifications/initialized' || method?.startsWith('notifications/')) {
        /* no reply to notifications */
      } else if (method === 'ping') reply({});
      else if (method === 'tools/list') reply({ tools: bridge.tools ?? TOOLS });
      else if (method === 'tools/call') {
        try {
          const result = await bridge.callTool(params?.name, params?.arguments ?? {}, { elicit: canElicit() ? elicit : undefined });
          const text = typeof result === 'string' ? result : JSON.stringify(result, null, 1);
          reply({ content: [{ type: 'text', text }], isError: false });
        } catch (e) {
          reply({ content: [{ type: 'text', text: `error: ${e.message}` }], isError: true });
        }
      } else if (method !== undefined) fail(-32601, `method not found: ${method}`);
    } catch (e) { fail(-32603, e.message); }
  }
  return rl;
}

// Run as a program only when this very file is the entry point; bundled into xarvis-mcp's cli.mjs it is a library.
const IS_MAIN = path.basename(fileURLToPath(import.meta.url)) === 'mcp-server.mjs' && !!process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
if (IS_MAIN && process.argv.includes('--print-token')) {
  process.stdout.write(bridgeToken() + '\n');
  process.exit(0);
}
if (IS_MAIN) {
  const { resolveFirewallConfig, wrapExtensionCall } = await import('./firewall/extension-wrapper.mjs');
  const argv = process.argv.slice(2);
  const opt = (n) => {
    let out;
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (a === n && i + 1 < argv.length) out = argv[++i];
      else if (a.startsWith(`${n}=`)) out = a.slice(n.length + 1);
    }
    return out;
  };
  let firewall, readOnly;
  try {
    ({ firewall, readOnly } = resolveFirewallConfig({ firewallArg: opt('--firewall'), argv, env: process.env }));
  } catch (e) {
    process.stderr.write(`[xarvis] ${e.message}\n`);
    process.exit(2);
  }
  const bridge = createBridge({ port: Number(process.env.XARVIS_BRIDGE_PORT ?? 17890) });
  try { await bridge.ready; } catch (e) {
    process.stderr.write(`[xarvis] cannot listen on 127.0.0.1:${process.env.XARVIS_BRIDGE_PORT ?? 17890}: ${e.message}. Is another Xarvis bridge running?\n`);
    process.exit(1);
  }
  process.stderr.write('[xarvis] bridge listening on ws://127.0.0.1:' + (process.env.XARVIS_BRIDGE_PORT ?? 17890) + ` (firewall ${firewall})\n`);
  const wrappedCall = wrapExtensionCall(bridge, { firewall, readOnly });
  const rl = serveMcp({ callTool: (n, a, ctx) => wrappedCall(n, a, ctx) });
  // The MCP client owns this process: when it closes stdin, wait for readline to flush any final line,
  // answer what was already asked (up to 60 s, since a call can be waiting on a human approval), flush stdout,
  // then exit and free the port.
  rl.on('close', async () => {
    let timer;
    await Promise.race([rl.idle(), new Promise((r) => { timer = setTimeout(r, 60_000); timer.unref(); })]);
    clearTimeout(timer);
    process.stdout.write('', () => process.exit(0));
  });
}
