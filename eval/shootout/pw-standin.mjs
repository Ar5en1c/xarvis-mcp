#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// STAND-IN for @playwright/mcp, for the loopback shootout only. It is not @playwright/mcp. It serves the four tools the
// shootout uses with @playwright/mcp's names and arguments, and builds its snapshot the way @playwright/mcp does:
// page.ariaSnapshot({ mode: 'ai' }) from the same playwright-core, with refs that browser_click and browser_type resolve
// through the aria-ref locator. Like @playwright/mcp it has no approval step: a click runs when it is asked for.
// Tonight's numbers use this stand-in because nothing may be downloaded; run.mjs --playwright-cmd swaps in the real one.
//
//   node eval/shootout/pw-standin.mjs --executable-path <chrome> [--loopback-only] [--viewport 1280x800]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { chromium } from 'playwright-core';

const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const [w, h] = (opt('--viewport') ?? '1280x800').split('x').map(Number);
const LOOP = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-standin-'));
const context = await chromium.launchPersistentContext(profile, { executablePath: opt('--executable-path'), headless: true, viewport: { width: w, height: h } });
const net = { total: 0, nonLoopback: 0 };
context.on('request', (r) => { net.total++; try { const u = new URL(r.url()); if (/^https?:$/.test(u.protocol) && !LOOP.has(u.hostname)) net.nonLoopback++; } catch { /* data: and the like */ } });
if (argv.includes('--loopback-only')) await context.route('**/*', (r) => { try { const u = new URL(r.request().url()); return !/^https?:$/.test(u.protocol) || LOOP.has(u.hostname) ? r.continue() : r.abort(); } catch { return r.abort(); } });
let page = context.pages()[0] ?? await context.newPage();

async function snapshotText() {
  const yaml = await page.ariaSnapshot({ mode: 'ai' });
  return `### Page state\n- Page URL: ${page.url()}\n- Page Title: ${await page.title()}\n- Page Snapshot:\n\`\`\`yaml\n${yaml}\n\`\`\``;
}
const TOOLS = [
  { name: 'browser_navigate', description: 'Navigate to a URL', inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
  { name: 'browser_snapshot', description: 'Capture accessibility snapshot of the current page', inputSchema: { type: 'object', properties: {} } },
  { name: 'browser_click', description: 'Perform click on a web page', inputSchema: { type: 'object', properties: { element: { type: 'string' }, ref: { type: 'string' } }, required: ['element', 'ref'] } },
  { name: 'browser_type', description: 'Type text into editable element', inputSchema: { type: 'object', properties: { element: { type: 'string' }, ref: { type: 'string' }, text: { type: 'string' }, submit: { type: 'boolean' } }, required: ['element', 'ref', 'text'] } },
  { name: 'standin_status', description: 'Request counts (stand-in only)', inputSchema: { type: 'object', properties: {} } },
];
async function call(name, a) {
  switch (name) {
    case 'browser_navigate': await page.goto(a.url, { waitUntil: 'load' }); return `### Ran Playwright code\nawait page.goto('${a.url}');\n- Page URL: ${page.url()}\n- Page Title: ${await page.title()}`;
    case 'browser_snapshot': return snapshotText();
    case 'browser_click': await page.locator(`aria-ref=${a.ref}`).click({ timeout: 5000 }); return `### Ran Playwright code\nawait page.getByRole(...).click(); // ${a.element}`;
    case 'browser_type': { const l = page.locator(`aria-ref=${a.ref}`); await l.fill(a.text, { timeout: 5000 }); if (a.submit) await l.press('Enter'); return `### Ran Playwright code\nawait page.getByRole(...).fill(${JSON.stringify(a.text)}); // ${a.element}`; }
    case 'standin_status': return JSON.stringify(net);
    default: throw Error(`unknown tool ${name}`);
  }
}
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const rl = readline.createInterface({ input: process.stdin });
const inflight = new Set();
rl.on('line', (line) => {
  const p = (async () => {
    let m; try { m = JSON.parse(line); } catch { return; }
    const { id, method, params } = m;
    if (id === undefined) return;
    if (method === 'initialize') send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'playwright-standin', version: '0' } } });
    else if (method === 'tools/list') send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    else if (method === 'tools/call') {
      try { send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: await call(params.name, params.arguments ?? {}) }] } }); }
      catch (e) { send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `### Error\n${e.message.split('\n')[0]}` }], isError: true } }); }
    } else if (method === 'ping') send({ jsonrpc: '2.0', id, result: {} });
    else send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
  })();
  inflight.add(p); p.finally(() => inflight.delete(p));
});
rl.on('close', async () => {
  await Promise.allSettled([...inflight]);
  await context.close().catch(() => {});
  fs.rmSync(profile, { recursive: true, force: true });
  process.exit(0);
});
