// SPDX-License-Identifier: Apache-2.0
// CDP mode approvals without a browser: the shared action gate (actWithGate) with fake page deps, and the MCP server's
// elicitation round trip over in-process streams. Every path that is not an explicit "accept, approve: true" refuses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import readline from 'node:readline';
import { actWithGate, type GateDeps, type GateCard, type BridgeSnap } from '../extension/src/agent/actgate.ts';
import type { Action, SnapshotIndex } from '../extension/src/contract/contract.ts';
// @ts-ignore plain .mjs module
import { serveMcp } from '../bridge/mcp-server.mjs';
// @ts-ignore plain .mjs module
import { approvalMessage, APPROVAL_SCHEMA, cdpTools, CDP_TOOL_NAMES } from '../bridge/drivers/cdp.mjs';
// @ts-ignore plain .mjs module
import { TOOLS } from '../bridge/mcp-server.mjs';

const INDEX: SnapshotIndex = {
  e1: { kind: 'button', label: 'Save draft' },
  e2: { kind: 'button', label: 'Delete account', risk: 'destructive', ctx: 'Danger zone' },
  e3: { kind: 'combobox', label: 'Action', opts: ['Keep', 'Remove all'] },
  e4: { kind: 'input', label: 'Name' },
};
const snapOf = (index = INDEX): BridgeSnap => ({ index, gen: 'g1' });
const act = (action: string, target: string | null, extra: Partial<Action> = {}) => ({ thought: 't', action, target, value: '', requires_approval: false, ...extra });

interface Log { asked: GateCard[]; ran: { a: Action; approved: boolean; card?: GateCard; gen?: string }[]; snaps: number }
function fake(answers: boolean[], replies: Partial<{ ok: boolean; detail: string; needsApproval: boolean; option: string }>[] = []): { deps: GateDeps; log: Log } {
  const log: Log = { asked: [], ran: [], snaps: 0 };
  const deps: GateDeps = {
    url: async () => 'http://127.0.0.1:1/page',
    snapshot: async () => { log.snaps++; return snapOf(); },
    execute: async (a, approved, card, gen) => { log.ran.push({ a, approved, card, gen }); return { ok: true, detail: 'done', ...(replies.shift() ?? {}) }; },
    requestApproval: async (_a, card) => { log.asked.push(card); return answers.shift() ?? false; },
  };
  return { deps, log };
}

test('gate: a destructive click is put to the human and runs only after approval', async () => {
  const { deps, log } = fake([true]);
  const { result, consumed } = await actWithGate(act('click', 'e2'), snapOf(), deps);
  assert.equal(log.asked.length, 1);
  assert.equal(log.asked[0].label, 'Delete account');
  assert.equal(log.asked[0].destructive, true);
  assert.equal(log.asked[0].ctx, 'Danger zone');
  assert.equal(log.asked[0].url, 'http://127.0.0.1:1/page');
  assert.equal(log.ran.length, 1);
  assert.equal(log.ran[0].approved, true);
  assert.equal(log.ran[0].gen, 'g1');
  assert.equal(result.ok, true);
  assert.equal(result.approved, true);
  assert.equal(consumed, true);
});

test('gate: a click with value null or no value runs first time, and a destructive one still asks', async () => {
  const { value: _drop, ...noValue } = act('click', 'e1');
  for (const raw of [{ ...noValue, value: null }, { ...noValue, value: undefined }, noValue]) {
    const { deps, log } = fake([]);
    const { result } = await actWithGate(raw, snapOf(), deps);
    assert.equal(result.ok, true);
    assert.equal(log.ran.length, 1);
    assert.equal(log.ran[0].a.value, '');
    const no = fake([false]);
    const { result: r2 } = await actWithGate({ ...raw, target: 'e2' }, snapOf(), no.deps);
    assert.equal(no.log.asked.length, 1);
    assert.equal(no.log.ran.length, 0);
    assert.equal(r2.rejected, true);
  }
});

test('gate: a declined destructive click never reaches the page, and the snapshot stays usable', async () => {
  const { deps, log } = fake([false]);
  const { result, consumed } = await actWithGate(act('click', 'e2'), snapOf(), deps);
  assert.equal(log.ran.length, 0);
  assert.equal(result.rejected, true);
  assert.equal(result.detail, 'rejected by user');
  assert.equal(consumed, false);
});

test('gate: requires_approval from the agent forces the prompt even on a harmless target', async () => {
  const { deps, log } = fake([false]);
  const { result } = await actWithGate(act('click', 'e1', { requires_approval: true }), snapOf(), deps);
  assert.equal(log.asked.length, 1);
  assert.equal(log.ran.length, 0);
  assert.equal(result.rejected, true);
});

test('gate: a harmless click runs without a prompt', async () => {
  const { deps, log } = fake([]);
  const { result } = await actWithGate(act('click', 'e1'), snapOf(), deps);
  assert.equal(log.asked.length, 0);
  assert.equal(log.ran.length, 1);
  assert.equal(log.ran[0].approved, false);
  assert.equal(result.ok, true);
});

test('gate: the page saying "needs approval" asks again with the option it shows, then runs approved', async () => {
  const { deps, log } = fake([true], [{ ok: false, needsApproval: true, option: 'Remove all', detail: 'destructive option' }, { ok: true, detail: 'selected' }]);
  const { result, consumed } = await actWithGate(act('select', 'e3', { value: 'Remove all' }), snapOf(), deps);
  assert.equal(log.asked.length, 1);
  assert.equal(log.asked[0].destructive, true);
  assert.equal(log.asked[0].option, 'Remove all');
  assert.equal(log.ran.length, 2);
  assert.deepEqual(log.ran.map((r) => r.approved), [false, true]);
  assert.equal(result.ok, true);
  assert.equal(result.approvalForced, true);
  assert.equal(consumed, true);
});

test('gate: declining the second prompt leaves the page untouched after the first refusal', async () => {
  const { deps, log } = fake([false], [{ ok: false, needsApproval: true, option: 'Remove all', detail: 'destructive option' }]);
  const { result, consumed } = await actWithGate(act('select', 'e3', { value: 'Remove all' }), snapOf(), deps);
  assert.equal(log.ran.length, 1);
  assert.equal(result.rejected, true);
  assert.equal(consumed, true);
});

test('gate: an id with no snapshot behind it is refused, and no fresh snapshot is taken to rescue it', async () => {
  const { deps, log } = fake([true]);
  const { result, consumed } = await actWithGate(act('click', 'e2'), null, deps);
  assert.equal(result.ok, false);
  assert.match(String((result.errors as string[])[0]), /no current snapshot/);
  assert.equal(log.snaps, 0);
  assert.equal(log.ran.length + log.asked.length, 0);
  assert.equal(consumed, false);
});

test('gate: an action with no target and no snapshot takes one first', async () => {
  const { deps, log } = fake([]);
  const { result } = await actWithGate(act('scroll', null, { value: 'down' }), null, deps);
  assert.equal(log.snaps, 1);
  assert.equal(result.verified, true);
});

test('gate: an unknown id or bad JSON is refused before anything runs', async () => {
  for (const raw of [act('click', 'e99'), 'not json at all', '{"action":"click"}']) {
    const { deps, log } = fake([true]);
    const { result } = await actWithGate(raw, snapOf(), deps);
    assert.equal(result.ok, false, String(raw));
    assert.equal(log.ran.length + log.asked.length, 0, String(raw));
  }
});

test('approval prompt text names the step, the shown option, the context and the page', () => {
  const m = approvalMessage({ action: 'select', value: 'Remove all', target: 'e3' }, { label: 'Action', option: 'Remove all items', ctx: 'Danger zone', destructive: true, url: 'http://127.0.0.1:1/p' });
  assert.match(m, /destructive step on http:\/\/127\.0\.0\.1:1\/p/);
  assert.match(m, /Action: select with "Remove all" on "Action"/);
  assert.match(m, /The page shows it as: "Remove all items"/);
  assert.match(m, /In: "Danger zone"/);
  assert.deepEqual(APPROVAL_SCHEMA.required, ['approve']);
  assert.equal(APPROVAL_SCHEMA.properties.approve.type, 'boolean');
});

test('CDP tool list keeps the extension tools and arguments, plus navigate and tabs', () => {
  const tools = cdpTools(TOOLS);
  assert.deepEqual(tools.map((t: { name: string }) => t.name), CDP_TOOL_NAMES);
  for (const t of tools) assert.ok(t.inputSchema, t.name);
  const snap = tools.find((t: { name: string }) => t.name === 'xarvis_snapshot');
  assert.deepEqual(snap.inputSchema, TOOLS.find((t: { name: string }) => t.name === 'xarvis_snapshot').inputSchema);
});

// ---- serveMcp elicitation round trip, in process ----

type Msg = { id?: unknown; method?: string; params?: any; result?: any; error?: any };
/** A server around a fake driver whose one tool asks the human through elicit and reports what came back. */
function harness(opts: { elicitTimeoutMs?: number } = {}) {
  const toServer = new PassThrough(), fromServer = new PassThrough();
  const seen: { elicit: unknown }[] = [];
  const bridge = {
    tools: [{ name: 'ask', description: 'x', inputSchema: { type: 'object' } }],
    async callTool(_name: string, _args: unknown, { elicit }: { elicit?: (p: unknown) => Promise<any> }) {
      seen.push({ elicit });
      if (!elicit) return { refused: 'no elicitation' };
      return { answer: await elicit({ message: 'ok?', requestedSchema: APPROVAL_SCHEMA }) };
    },
  };
  const rl = serveMcp(bridge, toServer, fromServer, opts);
  // In process nothing else holds the event loop open while a prompt waits (the real server has stdin).
  const keep = setInterval(() => {}, 1000);
  rl.on('close', () => clearInterval(keep));
  const inbox: Msg[] = [];
  const waiters: ((m: Msg) => void)[] = [];
  readline.createInterface({ input: fromServer }).on('line', (l) => { const m = JSON.parse(l); const w = waiters.shift(); if (w) w(m); else inbox.push(m); });
  const next = (): Promise<Msg> => inbox.length ? Promise.resolve(inbox.shift()!) : new Promise((r) => waiters.push(r));
  const send = (m: object) => toServer.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  return { send, next, seen, rl, toServer, done: () => toServer.end() };
}
async function init(h: ReturnType<typeof harness>, capabilities: object) {
  h.send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities, clientInfo: { name: 't', version: '1' } } });
  const r = await h.next();
  assert.equal(r.id, 1);
  h.send({ method: 'notifications/initialized' });
}
const answerOf = (m: Msg) => JSON.parse(m.result.content[0].text);

test('serveMcp: a client without the elicitation capability gets no elicit function (the driver must refuse)', async () => {
  const h = harness();
  await init(h, {});
  h.send({ id: 2, method: 'tools/call', params: { name: 'ask', arguments: {} } });
  const r = await h.next();
  assert.equal(r.id, 2);
  assert.deepEqual(answerOf(r), { refused: 'no elicitation' });
  assert.equal(h.seen[0].elicit, undefined);
  h.done();
});

test('serveMcp: elicitation/create goes to the client and its answer comes back to the tool', async () => {
  for (const answer of [{ action: 'accept', content: { approve: true } }, { action: 'decline' }, { action: 'accept', content: { approve: false } }]) {
    const h = harness();
    await init(h, { elicitation: {} });
    h.send({ id: 2, method: 'tools/call', params: { name: 'ask', arguments: {} } });
    const q = await h.next();
    assert.equal(q.method, 'elicitation/create');
    assert.equal(q.params.message, 'ok?');
    assert.match(String(q.id), /^xarvis-\d+$/);
    h.send({ id: 'xarvis-999', result: { action: 'accept', content: { approve: true } } }); // an id we never sent: ignored
    h.send({ id: q.id, result: answer });
    const r = await h.next();
    assert.equal(r.id, 2);
    assert.deepEqual(answerOf(r).answer, answer);
    h.done();
  }
});

test('serveMcp: a client error answer, a timeout and a closed connection all come back as cancel', async () => {
  {
    const h = harness();
    await init(h, { elicitation: {} });
    h.send({ id: 2, method: 'tools/call', params: { name: 'ask', arguments: {} } });
    const q = await h.next();
    h.send({ id: q.id, error: { code: -32603, message: 'boom' } });
    assert.equal(answerOf(await h.next()).answer.action, 'cancel');
    h.done();
  }
  {
    const h = harness({ elicitTimeoutMs: 50 });
    await init(h, { elicitation: {} });
    h.send({ id: 2, method: 'tools/call', params: { name: 'ask', arguments: {} } });
    await h.next(); // the prompt, never answered
    const a = answerOf(await h.next()).answer;
    assert.equal(a.action, 'cancel');
    assert.match(a.reason, /no answer/);
    h.done();
  }
  {
    const h = harness();
    await init(h, { elicitation: {} });
    h.send({ id: 2, method: 'tools/call', params: { name: 'ask', arguments: {} } });
    await h.next();
    h.toServer.end();
    const a = answerOf(await h.next()).answer;
    assert.equal(a.action, 'cancel');
    assert.match(a.reason, /closed/);
  }
});

test('serveMcp: a late answer after a timeout changes nothing', async () => {
  const h = harness({ elicitTimeoutMs: 30 });
  await init(h, { elicitation: {} });
  h.send({ id: 2, method: 'tools/call', params: { name: 'ask', arguments: {} } });
  const q = await h.next();
  assert.equal(answerOf(await h.next()).answer.action, 'cancel');
  h.send({ id: q.id, result: { action: 'accept', content: { approve: true } } });
  h.send({ id: 3, method: 'ping' });
  const r = await h.next();
  assert.equal(r.id, 3); // the late accept produced no output and no second tool result
  h.done();
});

test('serveMcp: a line that is JSON but not an object gets an error and the server keeps serving', async () => {
  const h = harness();
  await init(h, { elicitation: {} });
  for (const bad of ['null', '123', '[]', '"x"']) {
    h.toServer.write(bad + '\n');
    const r = await h.next();
    assert.equal(r.error.code, -32600, bad);
  }
  h.send({ id: 9, method: 'ping' });
  assert.equal((await h.next()).id, 9);
  h.done();
});

test('serveMcp: elicitation declared as false or a non object counts as no capability', async () => {
  for (const elicitation of [false, true, 'yes', 1]) {
    const h = harness();
    await init(h, { elicitation });
    h.send({ id: 2, method: 'tools/call', params: { name: 'ask', arguments: {} } });
    assert.deepEqual(answerOf(await h.next()), { refused: 'no elicitation' }, String(elicitation));
    h.done();
  }
});

test('gate: a missing action is refused with a message, not a crash', async () => {
  const { deps, log } = fake([true]);
  const { result } = await actWithGate(undefined, snapOf(), deps);
  assert.equal(result.ok, false);
  assert.match(String((result.errors as string[])[0]), /could not read the action/);
  assert.equal(log.ran.length + log.asked.length, 0);
});

test('gate: the card carries the text the target shows (or its label) for the page to check at execution', async () => {
  const index: SnapshotIndex = { ...INDEX, e5: { kind: 'button', label: 'Pay', shown: 'Pay $10', risk: 'destructive' } };
  for (const [id, want] of [['e5', 'Pay $10'], ['e2', 'Delete account']]) {
    const { deps, log } = fake([true]);
    await actWithGate(act('click', id), snapOf(index), deps);
    assert.equal(log.ran[0].card?.shown, want);
  }
});

test('cli: CDP only flags make auto mode pick CDP at once, and are refused with --mode extension', async () => {
  const { spawnSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-cli-'));
  const tokenFile = path.join(dir, 'token');
  fs.writeFileSync(tokenFile, 'a'.repeat(48) + '\n');
  const env = { ...process.env, XARVIS_TOKEN_FILE: tokenFile, XARVIS_BRIDGE_PORT: String(18990 + Math.floor(Math.random() * 9)) };
  const cli = path.resolve(import.meta.dirname, '../bridge/cli.mjs');
  try {
    const t0 = Date.now();
    const a = spawnSync(process.execPath, [cli, '--executable-path', path.join(dir, 'no-chrome')], { env, input: '', encoding: 'utf8', timeout: 20_000 });
    assert.equal(a.status, 3, a.stderr); // went straight to CDP and found no browser, no 35 s wait for the extension
    assert.ok(Date.now() - t0 < 10_000);
    const b = spawnSync(process.execPath, [cli, '--mode', 'extension', '--headless'], { env, input: '', encoding: 'utf8', timeout: 20_000 });
    assert.equal(b.status, 2, b.stderr);
    assert.match(b.stderr, /only apply to --mode cdp/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
