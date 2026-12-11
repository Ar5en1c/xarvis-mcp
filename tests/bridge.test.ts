// SPDX-License-Identifier: Apache-2.0
// Bridge: a real MCP stdio round trip through bridge/mcp-server.mjs to a fake extension socket, origin pinning,
// and the model server's Range handling and allow list.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import WebSocket from 'ws';
// @ts-ignore plain .mjs module
import { startModelServer, resolveFile } from '../bridge/model-server.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const ORIGIN = JSON.parse(fs.readFileSync(path.join(ROOT, 'bridge/extension-id.json'), 'utf8')).origin;
const PORT = 17990 + Math.floor(Math.random() * 9);

test('MCP stdio round trip: initialize, tools/list, tools/call through the WebSocket to the extension', async () => {
  const child = spawn(process.execPath, [path.join(ROOT, 'bridge/mcp-server.mjs')], { env: { ...process.env, XARVIS_BRIDGE_PORT: String(PORT) }, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = readline.createInterface({ input: child.stdout });
  const replies = new Map<number, any>();
  const waiters = new Map<number, (v: any) => void>();
  lines.on('line', (l) => { const m = JSON.parse(l); if (waiters.has(m.id)) waiters.get(m.id)!(m); else replies.set(m.id, m); });
  const rpc = (id: number, method: string, params?: unknown) => new Promise<any>((res) => { waiters.set(id, res); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  try {
    await new Promise<void>((res) => child.stderr.on('data', (d) => { if (String(d).includes('bridge listening')) res(); }));
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.equal(init.result.serverInfo.name, 'xarvis');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const list = await rpc(2, 'tools/list');
    assert.deepEqual(list.result.tools.map((t: any) => t.name), ['xarvis_snapshot', 'xarvis_act', 'xarvis_run_local_task', 'xarvis_extract', 'xarvis_status']);

    // A web page origin is refused; the pinned extension origin is accepted.
    await assert.rejects(new Promise((res, rej) => { const w = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin: 'https://evil.example' }); w.on('open', res); w.on('error', rej); }));
    const ext = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin: ORIGIN });
    await new Promise((res) => ext.on('open', res));
    ext.on('message', (d: WebSocket.RawData) => {
      const m = JSON.parse(String(d));
      if (m.method === 'snapshot') ext.send(JSON.stringify({ id: m.id, result: { text: 'XARVIS/SNAPSHOT v1\n---\n[e1] button label="Go"', tab: m.params.tab ?? null } }));
      else ext.send(JSON.stringify({ id: m.id, error: `no ${m.method}` }));
    });
    const snap = await rpc(3, 'tools/call', { name: 'xarvis_snapshot', arguments: { tab: 'fixtures' } });
    assert.equal(snap.result.isError, false);
    assert.match(snap.result.content[0].text, /\[e1\] button label=\\"Go\\"/);
    assert.match(snap.result.content[0].text, /"tab": "fixtures"/);
    const bad = await rpc(4, 'tools/call', { name: 'xarvis_extract', arguments: {} });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /no extract/);
    const unknown = await rpc(5, 'nope/nope');
    assert.equal(unknown.error.code, -32601);
    ext.close();
  } finally { child.kill(); }
});

test('model server: Range reads, 416, allow list, no path escape', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-ms-'));
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), '0123456789');
    fs.writeFileSync(path.join(dir, 'secret.txt'), 'no');
    const mtp = path.join(dir, 'mtp-q4-hot16k.safetensors');
    fs.writeFileSync(mtp, 'abc');
    const { server, port } = await startModelServer({ port: 0, modelDir: dir, mtpFile: mtp });
    const base = `http://127.0.0.1:${(server.address() as any).port ?? port}`;
    try {
      const r = await fetch(`${base}/model/config.json`, { headers: { Range: 'bytes=2-5' } });
      assert.equal(r.status, 206);
      assert.equal(await r.text(), '2345');
      assert.equal(r.headers.get('content-range'), 'bytes 2-5/10');
      assert.equal((await fetch(`${base}/model/config.json`, { headers: { Range: 'bytes=20-' } })).status, 416);
      assert.equal(await (await fetch(`${base}/mtp/mtp-q4-hot16k.safetensors`)).text(), 'abc');
      assert.equal((await fetch(`${base}/model/secret.txt`)).status, 404);
      assert.equal((await fetch(`${base}/model/..%2Fsecret.txt`)).status, 404);
      assert.equal((await fetch(`${base}/model/config.json`, { method: 'POST' })).status, 405);
      assert.equal(resolveFile('/model/../../etc/passwd', dir, mtp), null);
    } finally { server.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
