// SPDX-License-Identifier: Apache-2.0
// A small MCP client over stdio for tests and benchmarks: spawns a server, initializes, calls tools, and answers the
// server's own requests (elicitation/create) with a policy the caller sets. Records every prompt it was shown.
import { spawn } from 'node:child_process';
import readline from 'node:readline';

/**
 * elicitation: false (the client does not declare the capability), or a function (params) => result, for example
 * () => ({ action: 'decline' }) or () => ({ action: 'accept', content: { approve: true } }).
 */
export async function connectMcp(command, args, { env = process.env, elicitation = false, clientName = 'xarvis-test', cwd } = {}) {
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env, cwd });
  const stderr = [];
  child.stderr.on('data', (d) => stderr.push(...String(d).split('\n').filter(Boolean)));
  let fail = null;
  const exit = new Promise((r) => child.on('exit', (code, signal) => { fail?.(`exited (code ${code}${signal ? `, ${signal}` : ''}): ${stderr.slice(-3).join(' | ')}`); r({ code, signal }); }));
  const s = await mcpSession(child.stdin, child.stdout, { elicitation, clientName, onFail: (f) => { fail = f; } });
  return {
    ...s, stderr, child,
    close: async () => { child.stdin.end(); const t = setTimeout(() => child.kill('SIGKILL'), 20_000); const r = await exit; clearTimeout(t); return r; },
    kill: () => child.kill('SIGKILL'),
  };
}

/** The same client over a pair of streams (an in-process server): toServer is written to, fromServer is read. */
export async function mcpSession(toServer, fromServer, { elicitation = false, clientName = 'xarvis-test', onFail } = {}) {
  const pending = new Map();
  const prompts = [];
  let nextId = 1, exited = null, policy = elicitation;
  onFail?.((why) => { exited = why; for (const [, p] of pending) p.reject(Error(`server ${why}`)); pending.clear(); });
  const write = (m) => { if (!exited) toServer.write(JSON.stringify(m) + '\n'); };
  readline.createInterface({ input: fromServer }).on('line', async (line) => {
    let m; try { m = JSON.parse(line); } catch { return; }
    if (m.method && m.id !== undefined) {
      // A request from the server.
      if (m.method === 'elicitation/create' && typeof policy === 'function') {
        prompts.push(m.params);
        let result;
        try { result = await policy(m.params); } catch (e) { write({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: e.message } }); return; }
        if (result === undefined) return; // leave it unanswered (timeout and close tests)
        write({ jsonrpc: '2.0', id: m.id, result });
      } else write({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `client does not support ${m.method}` } });
      return;
    }
    if (m.id !== undefined && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); p.resolve(m); }
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    if (exited) { reject(Error(`server ${exited}`)); return; }
    const id = nextId++; pending.set(id, { resolve, reject }); write({ jsonrpc: '2.0', id, method, params });
  });
  const capabilities = typeof elicitation === 'function' ? { elicitation: {} } : {};
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities, clientInfo: { name: clientName, version: '1' } });
  if (init.error) throw Error(`initialize: ${init.error.message}`);
  write({ jsonrpc: '2.0', method: 'notifications/initialized' });

  /** Call a tool; returns { ok, text, json, ms }. Never throws for a tool error. */
  async function tool(name, args = {}) {
    const t0 = performance.now();
    const r = await rpc('tools/call', { name, arguments: args });
    const ms = performance.now() - t0;
    if (r.error) return { ok: false, text: r.error.message, json: null, ms };
    const text = (r.result?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    let json = null; try { json = JSON.parse(text); } catch { /* plain text */ }
    return { ok: !r.result?.isError, text, json, ms };
  }
  return {
    init: init.result, tool, rpc, prompts,
    listTools: async () => (await rpc('tools/list')).result?.tools ?? [],
    setElicitation: (fn) => { policy = fn; },
  };
}
