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
import crypto from 'node:crypto';
import WebSocket from 'ws';
import http from 'node:http';
// @ts-ignore plain .mjs module
import { startModelServer, resolveFile } from '../bridge/model-server.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const ORIGIN = JSON.parse(fs.readFileSync(path.join(ROOT, 'bridge/extension-id.json'), 'utf8')).origin;
const PORT = 17990 + Math.floor(Math.random() * 9);
const TOKEN = crypto.randomBytes(24).toString('hex');
const proof = (label: string, nonce: string, token = TOKEN) => crypto.createHmac('sha256', token).update(`${label}:${nonce}`).digest('hex');

/** A fake extension that does the pairing handshake; resolves once the bridge proved the token back. */
function pairedExtension(token = TOKEN): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin: ORIGIN });
    const nonce = crypto.randomBytes(16).toString('hex');
    ws.on('close', (code) => reject(new Error(`closed ${code}`)));
    ws.on('error', reject);
    ws.on('message', function first(d: WebSocket.RawData) {
      const m = JSON.parse(String(d));
      if (m.challenge) ws.send(JSON.stringify({ hello: 'xarvis-extension', nonce, proof: proof('xarvis-ext', m.challenge, token) }));
      else if (m.proof) { assert.equal(m.proof, proof('xarvis-bridge', nonce)); ws.off('message', first); ws.removeAllListeners('close'); resolve(ws); }
    });
  });
}

test('MCP stdio round trip: initialize, tools/list, tools/call through the WebSocket to the extension', async () => {
  const tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-tok-')), 'token');
  fs.writeFileSync(tokenFile, TOKEN + '\n');
  const child = spawn(process.execPath, [path.join(ROOT, 'bridge/mcp-server.mjs')], { env: { ...process.env, XARVIS_BRIDGE_PORT: String(PORT), XARVIS_TOKEN_FILE: tokenFile }, stdio: ['pipe', 'pipe', 'pipe'] });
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
    // The right origin with the wrong token is closed before it gets any command.
    await assert.rejects(pairedExtension('0'.repeat(48)), /closed 4003/);
    const ext = await pairedExtension();
    ext.on('message', (d: WebSocket.RawData) => {
      const m = JSON.parse(String(d));
      // Answered after a short delay, so the stdin close check below has a call in flight.
      if (m.method === 'snapshot') setTimeout(() => ext.send(JSON.stringify({ id: m.id, result: { text: 'XARVIS/SNAPSHOT v1\n---\n[e1] button label="Go"', tab: m.params.tab ?? null } })), 300);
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
    // The client sends a call and closes stdin at once: the call is still answered, then the bridge exits.
    const exited = new Promise<number | null>((res) => child.on('exit', res));
    const last = rpc(6, 'tools/call', { name: 'xarvis_snapshot', arguments: {} });
    child.stdin.end();
    assert.equal((await last).result.isError, false);
    assert.equal(await exited, 0);
    ext.close();
  } finally { child.kill(); fs.rmSync(path.dirname(tokenFile), { recursive: true, force: true }); }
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
      // A file's identity for caches: changes when the file is replaced or served from another path.
      const tag1 = r.headers.get('etag');
      assert.match(tag1 ?? '', /^"a-[0-9a-f]+-[0-9a-f]{12}"$/);
      const sameTime = new Date(Math.floor(Date.now() / 1000) * 1000 + 5000);
      fs.utimesSync(path.join(dir, 'config.json'), sameTime, sameTime);
      const tag2 = (await fetch(`${base}/model/config.json`, { method: 'HEAD' })).headers.get('etag');
      assert.notEqual(tag2, tag1);
      // Same size and preserved mtime in a different directory must still get a different ETag.
      const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-ms2-'));
      try {
        fs.writeFileSync(path.join(dir2, 'config.json'), '9876543210');
        fs.utimesSync(path.join(dir2, 'config.json'), sameTime, sameTime);
        const s2 = await startModelServer({ port: 0, modelDir: dir2, mtpFile: mtp });
        try {
          const base2 = `http://127.0.0.1:${(s2.server.address() as any).port ?? s2.port}`;
          const tagOtherDir = (await fetch(`${base2}/model/config.json`, { method: 'HEAD' })).headers.get('etag');
          assert.notEqual(tagOtherDir, tag2);
        } finally { s2.server.close(); }
      } finally { fs.rmSync(dir2, { recursive: true, force: true }); }
      assert.equal((await fetch(`${base}/model/config.json`, { headers: { Range: 'bytes=20-' } })).status, 416);
      assert.equal(await (await fetch(`${base}/mtp/mtp-q4-hot16k.safetensors`)).text(), 'abc');
      assert.equal((await fetch(`${base}/model/secret.txt`)).status, 404);
      assert.equal((await fetch(`${base}/model/..%2Fsecret.txt`)).status, 404);
      assert.equal((await fetch(`${base}/model/config.json`, { method: 'POST' })).status, 405);
      assert.equal(resolveFile('/model/../../etc/passwd', dir, mtp), null);
      // DNS rebinding: a page on its own name that resolves to 127.0.0.1 sends that Host and is refused.
      const rebound = await new Promise<number>((res, rej) => {
        const rq = http.request({ host: '127.0.0.1', port: (server.address() as any).port, path: '/model/config.json', headers: { Host: 'evil.example:17891' } }, (r) => { r.resume(); res(r.statusCode ?? 0); });
        rq.on('error', rej); rq.end();
      });
      assert.equal(rebound, 421);
    } finally { server.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
