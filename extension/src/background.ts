// SPDX-License-Identifier: Apache-2.0
// Service worker: one control surface for humans (side panel) and local agents (bridge WebSocket on 127.0.0.1).
// Owns the agent loop, the approval gate, the offscreen WebGPU host and the content script plumbing.
import type { Action, SnapshotIndex } from './contract/contract.ts';
import { firstJsonObject, verifyAction } from './contract/verify.ts';
import { canonicalAction } from './contract/contract.ts';
import { runTask, gateNeeded, type ApprovalCard, type RunResult, type StepRecord } from './agent/loop.ts';
import type { AgentEvent, ContentRequest, GenerateReply, ModelStatus, SnapshotReply } from './shared/messages.ts';
import type { ChatMsg } from './contract/prompt.ts';

const BRIDGE_URL = 'ws://127.0.0.1:17890';
const DEFAULTS = {
  modelBase: 'http://127.0.0.1:17891/model',
  mtpUrl: 'http://127.0.0.1:17891/mtp/mtp-q4-hot16k.safetensors',
  mtpSha256: '034563b4ec7dfcc89040cf872722b9231e0f74e39f2b31791c93feb1ff8e6590',
  opfs: true,
  turbo: true,
  maxSteps: 12,
  maxNewTokens: 96,
  /** Pairing secret for the local bridge (bridge/mcp-server.mjs --print-token). Empty: the bridge stays off. */
  bridgeToken: '',
};
type Settings = typeof DEFAULTS;
const SIDEPANEL_URL = chrome.runtime.getURL('sidepanel.html');
const APPROVAL_TIMEOUT_MS = 10 * 60_000;

let model: ModelStatus = { state: 'idle' };
let lastWebTab: number | null = null;
/**
 * The bridge agent's own latest snapshot: the tab, its index, and the content script's token for it. xarvis_act ids
 * are checked against this one only. Any other snapshot (a run's), navigation, or an act clears it.
 */
let bridgeSnap: { tabId: number; index: SnapshotIndex; gen?: string } | null = null;
const dropBridgeSnap = (tabId: number) => { if (bridgeSnap?.tabId === tabId) bridgeSnap = null; };
const panels = new Set<chrome.runtime.Port>();
interface Pending { resolve: (ok: boolean) => void; ev: Extract<AgentEvent, { type: 'approval' }> }
const pending = new Map<string, Pending>();
let run: { id: string; stop: boolean; steps: StepRecord[]; task: string } | null = null;
let ws: WebSocket | null = null;
let bridgeUp = false;

async function settings(): Promise<Settings> {
  const s = await chrome.storage.local.get('settings');
  return { ...DEFAULTS, ...(s.settings ?? {}) };
}

function emit(ev: AgentEvent): void {
  for (const p of panels) { try { p.postMessage(ev); } catch { panels.delete(p); } }
  if (ws && bridgeUp && (ev.type === 'step' || ev.type === 'approval' || ev.type === 'run-end')) {
    try { ws.send(JSON.stringify({ event: ev })); } catch { /* bridge gone */ }
  }
}

// ------------------------------------------------------------------ tabs and content script
const isWeb = (url?: string) => !!url && /^(https?|file):/.test(url);

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const t = await chrome.tabs.get(tabId).catch(() => null);
  if (t && isWeb(t.url)) lastWebTab = tabId;
});
chrome.tabs.onUpdated.addListener((tabId, info, tab) => { if (tab.active && isWeb(tab.url)) lastWebTab = tabId; if (info.url) dropBridgeSnap(tabId); });
chrome.tabs.onRemoved.addListener((tabId) => { dropBridgeSnap(tabId); if (lastWebTab === tabId) lastWebTab = null; });

async function targetTab(hint?: string): Promise<chrome.tabs.Tab> {
  const tabs = await chrome.tabs.query({});
  if (hint) {
    const t = tabs.find((x) => isWeb(x.url) && x.url!.includes(hint));
    if (!t) throw Error(`no open tab matches "${hint}"`);
    return t;
  }
  if (lastWebTab !== null) { const t = tabs.find((x) => x.id === lastWebTab); if (t && isWeb(t.url)) return t; }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active && isWeb(active.url)) return active;
  const any = tabs.find((x) => isWeb(x.url));
  if (!any) throw Error('no web page tab is open');
  return any;
}

async function sendContent<T>(tabId: number, msg: ContentRequest): Promise<T> {
  try {
    return await chrome.tabs.sendMessage(tabId, msg) as T;
  } catch (e) {
    if (!/Receiving end does not exist|Could not establish connection/.test(String((e as Error).message))) throw e;
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return await chrome.tabs.sendMessage(tabId, msg) as T;
  }
}

async function waitForLoad(tabId: number, ms = 8000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t || t.status === 'complete') return;
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function snapshot(tabId: number, forBridge = false, opts: { goal?: string; maxTokens?: number } = {}): Promise<SnapshotReply> {
  await waitForLoad(tabId);
  const r = await sendContent<SnapshotReply>(tabId, { to: 'content', type: 'snapshot', goal: opts.goal, maxTokens: opts.maxTokens });
  if (!r?.ok) throw Error(r?.detail ?? 'snapshot failed');
  // A new snapshot renumbers the page, so whatever ids the bridge agent holds are void unless this is its own.
  if (forBridge) bridgeSnap = { tabId, index: r.index, gen: r.gen }; else bridgeSnap = null;
  return r;
}

/** card: what the human approved, with the URL the card showed. gen: token of the snapshot the ids came from. */
async function executeOn(tabId: number, action: Action, approved: boolean, card: (ApprovalCard & { url?: string }) | undefined, gen: string | undefined) {
  const url0 = (await chrome.tabs.get(tabId)).url;
  // The page the human approved on, or nothing: an app can change route under the same DOM nodes.
  if (approved && card?.url !== undefined && url0 !== card.url) return { ok: false, detail: `the page changed since the approval (${url0}); not run` };
  try {
    const r = await sendContent<{ ok: boolean; detail: string; repaired?: boolean; data?: unknown; needsApproval?: boolean; option?: string }>(tabId, { to: 'content', type: 'execute', action, approved, approvedLabel: approved ? card?.label : undefined, approvedOption: approved ? card?.option : undefined, approvedCtx: approved ? card?.ctx : undefined, approvedDestructive: approved ? card?.destructive : undefined, gen });
    return r ?? { ok: false, detail: 'no reply from the page' };
  } catch (e) {
    // A click that navigates tears down the content script before it can answer.
    await new Promise((r) => setTimeout(r, 300));
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (t && t.url !== url0) return { ok: true, detail: 'navigated' };
    return { ok: false, detail: `page error: ${(e as Error).message}` };
  }
}

// ------------------------------------------------------------------ offscreen model host
async function ensureOffscreen(): Promise<void> {
  const url = chrome.runtime.getURL('offscreen.html');
  const ctx = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT], documentUrls: [url] });
  if (ctx.length) return;
  await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: [chrome.offscreen.Reason.WORKERS], justification: 'Runs the local WebGPU language model (youxai-webgpu) that plans page actions.' });
}

async function loadModel(): Promise<ModelStatus> {
  if (model.state === 'ready') return model;
  await ensureOffscreen();
  const s = await settings();
  const st: ModelStatus = await chrome.runtime.sendMessage({ to: 'offscreen', type: 'load', modelBase: s.modelBase, mtpUrl: s.mtpUrl, mtpSha256: s.mtpSha256, opfs: s.opfs });
  model = st;
  emit({ type: 'model', status: model });
  return model;
}

/** Drop the GPU model (closes the offscreen document); the next load reads the OPFS copy. */
async function unloadModel(): Promise<void> {
  assertIdle();
  const url = chrome.runtime.getURL('offscreen.html');
  const ctx = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT], documentUrls: [url] });
  if (ctx.length) await chrome.offscreen.closeDocument();
  model = { state: 'idle' };
  emit({ type: 'model', status: model });
}

async function generate(messages: ChatMsg[], o: { structured?: boolean } = {}): Promise<GenerateReply> {
  if (model.state !== 'ready') { const st = await loadModel(); if (st.state !== 'ready') throw Error(`model not ready: ${st.error ?? st.state}`); }
  const s = await settings();
  const r: GenerateReply = await chrome.runtime.sendMessage({ to: 'offscreen', type: 'generate', messages, maxNewTokens: s.maxNewTokens, turbo: s.turbo, structured: o.structured === true });
  if (!r?.ok) throw Error(r?.error ?? 'generate failed');
  return r;
}

// ------------------------------------------------------------------ approval gate
function requestApproval(runId: string, action: Action, card: ApprovalCard, url: string, source: 'panel' | 'bridge'): Promise<boolean> {
  const approvalId = crypto.randomUUID();
  const ev: Extract<AgentEvent, { type: 'approval' }> = { type: 'approval', runId, approvalId, action, label: card.label, url, source, destructive: card.destructive, option: card.option, ctx: card.ctx };
  chrome.action.setBadgeText({ text: '!' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: '#d4a017' }).catch(() => {});
  return new Promise<boolean>((resolve) => {
    pending.set(approvalId, { resolve, ev });
    emit(ev);
    // Nobody answered: treat silence as a no.
    setTimeout(() => { if (pending.has(approvalId)) decide(approvalId, false); }, APPROVAL_TIMEOUT_MS);
  }).finally(() => {
    pending.delete(approvalId);
    if (!pending.size) chrome.action.setBadgeText({ text: '' }).catch(() => {});
  });
}

function decide(approvalId: string, approved: boolean): boolean {
  const p = pending.get(approvalId);
  if (!p) return false;
  emit({ type: 'approval-closed', approvalId, approved });
  p.resolve(approved);
  return true;
}

// ------------------------------------------------------------------ tasks
/**
 * One page operation at a time. Nothing new may touch a page while a run, an agent action, a snapshot or an approval
 * is open: a new snapshot would remap ids under it. The claim is taken synchronously, before any await, so two
 * requests that arrive together cannot both pass.
 */
let busy: string | null = null;
function assertIdle(): void {
  if (pending.size) throw Error('an approval is pending in the Xarvis side panel; wait for it');
  if (run) throw Error(`a task is running ("${run.task.slice(0, 60)}")`);
  if (busy) throw Error(`another ${busy} is in progress`);
}
async function exclusive<T>(what: string, fn: () => Promise<T>): Promise<T> {
  assertIdle();
  busy = what;
  try { return await fn(); } finally { busy = null; }
}

function runOnTab(task: string, tabHint: string | undefined, source: 'panel' | 'bridge', maxSteps?: number) {
  return exclusive('task', () => runOnTabInner(task, tabHint, source, maxSteps));
}

async function runOnTabInner(task: string, tabHint: string | undefined, source: 'panel' | 'bridge', maxSteps?: number) {
  const s = await settings();
  const tab = await targetTab(tabHint);
  const tabId = tab.id!;
  const id = crypto.randomUUID().slice(0, 8);
  run = { id, stop: false, steps: [], task };
  emit({ type: 'run-start', runId: id, task, tabUrl: tab.url ?? '', source });
  const perf = { tokens: 0, genMs: 0, tpsSum: 0, gens: 0 };
  let gen: string | undefined; // token of this run's latest snapshot; a snapshot taken by anything else makes actions refuse
  let approvedUrl: string | undefined; // the URL shown on the latest approval card
  let result: RunResult;
  try {
    result = await runTask(task, {
      // The task is the goal: when the page does not fit the budget, the snapshot keeps what matches the task.
      snapshot: async () => { const r = await snapshot(tabId, false, { goal: task }); gen = r.gen; return { text: r.text, index: r.index }; },
      generate: async (m, o) => { const g = await generate(m, o); perf.tokens += g.tokens; perf.genMs += g.ms; perf.tpsSum += g.tps; perf.gens++; return g; },
      execute: (a, approved, card) => executeOn(tabId, a, approved, card && { ...card, url: approvedUrl }, gen),
      requestApproval: async (a, card) => { approvedUrl = (await chrome.tabs.get(tabId)).url; return requestApproval(id, a, card, approvedUrl ?? '', source); },
      onStep: (r) => {
        run?.steps.push(r);
        emit({ type: 'step', runId: id, step: r.step, thought: r.action?.thought ?? '', action: r.action, label: r.label, outcome: r.outcome, tps: r.tps, tokens: r.tokens, ttftMs: r.ttftMs, repaired: r.repaired, approvalForced: r.approvalForced, detail: r.detail });
      },
      shouldStop: () => run?.stop === true,
    }, Math.max(1, Math.min(40, Math.floor(maxSteps ?? s.maxSteps))));
  } catch (e) {
    result = { status: 'error', summary: (e as Error).message, steps: run?.steps ?? [], extracted: [] };
  } finally {
    if (run?.id === id) run = null;
  }
  emit({ type: 'run-end', runId: id, status: result.status, summary: result.summary });
  return { runId: id, ...result, perf: { tokens: perf.tokens, meanTps: perf.gens ? perf.tpsSum / perf.gens : 0, genMs: Math.round(perf.genMs), generations: perf.gens } };
}

/** One action from an agent: verified against the tab's latest snapshot, gated, executed. */
function actOnTab(raw: unknown, tabHint?: string) {
  return exclusive('action', () => actOnTabInner(raw, tabHint));
}

async function actOnTabInner(raw: unknown, tabHint?: string) {
  const tab = await targetTab(tabHint);
  const tabId = tab.id!;
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  // Read the target the way the verifier will (fences stripped, first JSON object), so the snapshot check can't be skipped.
  const target = (() => { try { return (JSON.parse(firstJsonObject(text) ?? 'null') as { target?: unknown } | null)?.target; } catch { return undefined; } })();
  if (target === undefined) return { ok: false, verified: false, errors: ['could not read the action\'s target; send one contract v1 JSON object'] };
  let snap = bridgeSnap?.tabId === tabId ? bridgeSnap : null;
  if (!snap) {
    // Ids only mean something against the snapshot they came from, on the tab it came from.
    if (typeof target === 'string') return { ok: false, verified: false, errors: ['no current snapshot of this tab (the page changed, another snapshot was taken, or it was a different tab); call xarvis_snapshot again and use its ids'] };
    const r = await snapshot(tabId, true);
    snap = { tabId, index: r.index, gen: r.gen };
  }
  const { index, gen } = snap;
  const v = verifyAction(text, index);
  if (!v.ok || !v.action) return { ok: false, verified: false, errors: v.errors };
  const a = v.action;
  const entry = a.target ? index[a.target] : undefined;
  let card: ApprovalCard & { url?: string } = { label: entry?.label ?? '', destructive: entry?.risk === 'destructive', ctx: entry?.ctx, option: entry?.shown, url: tab.url };
  let approved = false;
  let approvalForced = v.approval_forced;
  const rejected = { ok: false, verified: true, action: canonicalAction(a), rejected: true, detail: 'rejected by user' };
  if (gateNeeded(a, index)) {
    approved = await requestApproval('bridge', a, card, tab.url ?? '', 'bridge');
    if (!approved) return rejected;
  }
  let r = await executeOn(tabId, a, approved, card, gen);
  if (!r.ok && r.needsApproval) {
    approvalForced = true;
    card = { ...card, destructive: true, option: r.option ?? card.option };
    approved = await requestApproval('bridge', a, card, tab.url ?? '', 'bridge');
    if (!approved) { bridgeSnap = null; return rejected; }
    r = await executeOn(tabId, a, true, card, gen);
  }
  bridgeSnap = null; // the page changed; the next act verifies against a new snapshot
  return { ...r, verified: true, action: canonicalAction(a), approved, approvalForced };
}

/** Constant time string compare for the pairing proof. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// ------------------------------------------------------------------ side panel
chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'xarvis-panel' || !port.sender?.url?.startsWith(SIDEPANEL_URL)) { port.disconnect(); return; }
  panels.add(port);
  port.onDisconnect.addListener(() => panels.delete(port));
  port.postMessage({ type: 'model', status: model } satisfies AgentEvent);
  port.postMessage({ type: 'bridge', connected: bridgeUp } satisfies AgentEvent);
  for (const p of pending.values()) port.postMessage(p.ev);
  port.onMessage.addListener(async (m: { type: string; task?: string; approvalId?: string; approved?: boolean; token?: string }) => {
    if (m.type === 'ping') return;
    if (m.type === 'run' && m.task) runOnTab(m.task, undefined, 'panel').catch((e) => port.postMessage({ type: 'run-end', runId: '', status: 'error', summary: (e as Error).message }));
    if (m.type === 'stop' && run) run.stop = true;
    if (m.type === 'load') loadModel().catch(() => {});
    // Approvals come only from the extension's own side panel page (checked on connect above).
    if (m.type === 'decide' && m.approvalId) decide(m.approvalId, m.approved === true);
    if (m.type === 'pair' && typeof m.token === 'string') {
      const s = await chrome.storage.local.get('settings');
      await chrome.storage.local.set({ settings: { ...(s.settings ?? {}), bridgeToken: m.token.trim() } });
      try { ws?.close(); } catch { /* none */ }
      ws = null; bridgeUp = false;
      connectBridge();
    }
  });
});

chrome.runtime.onMessage.addListener((msg: { to?: string; type?: string; status?: ModelStatus }, sender) => {
  if (sender.id !== chrome.runtime.id || msg?.to !== 'worker') return false;
  if (msg.type === 'model-status' && msg.status) { model = msg.status; emit({ type: 'model', status: model }); }
  return false;
});

// ------------------------------------------------------------------ local agent bridge (WebSocket client to 127.0.0.1)
async function hmacHex(token: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg)))).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function connectBridge(): Promise<void> {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const token = (await settings()).bridgeToken;
  if (!token) return; // not paired: no socket at all
  let sock: WebSocket;
  try { sock = new WebSocket(BRIDGE_URL); } catch { return; }
  ws = sock;
  // Mutual proof of the pairing token: whoever listens on the port gets no command answered until it proves it holds the token too.
  let authed = false;
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16))).map((b) => b.toString(16).padStart(2, '0')).join('');
  sock.onclose = () => { if (ws === sock) { ws = null; if (bridgeUp) { bridgeUp = false; emit({ type: 'bridge', connected: false }); } } };
  sock.onerror = () => {};
  sock.onmessage = async (e) => {
    let req: { id: number; method: string; params?: Record<string, unknown>; challenge?: string; proof?: string };
    try { req = JSON.parse(String(e.data)); } catch { return; }
    if (!authed) {
      if (typeof req.challenge === 'string') {
        sock.send(JSON.stringify({ hello: 'xarvis-extension', version: chrome.runtime.getManifest().version, contract: 'xarvis.dom_action.v1', nonce, proof: await hmacHex(token, `xarvis-ext:${req.challenge}`) }));
      } else if (typeof req.proof === 'string') {
        if (!sameText(req.proof, await hmacHex(token, `xarvis-bridge:${nonce}`))) { sock.close(4003, 'bridge failed pairing proof'); return; }
        authed = true; bridgeUp = true;
        emit({ type: 'bridge', connected: true });
      }
      return;
    }
    if (typeof req.id !== 'number') return;
    const p = req.params ?? {};
    const tab = typeof p.tab === 'string' ? p.tab : undefined;
    try {
      let result: unknown;
      switch (req.method) {
        case 'status': {
          const t = await targetTab(tab).catch(() => null);
          result = { model, bridge: true, tab: t ? { id: t.id, url: t.url, title: t.title } : null, running: run ? run.task : null, pendingApprovals: pending.size };
          break;
        }
        case 'load_model': result = await loadModel(); break;
        case 'unload_model': await unloadModel(); result = model; break;
        case 'snapshot': result = await exclusive('snapshot', async () => { const t = await targetTab(tab); const goal = typeof p.goal === 'string' && p.goal.trim() ? p.goal : undefined; const r = await snapshot(t.id!, true, { goal, maxTokens: typeof p.maxTokens === 'number' ? p.maxTokens : undefined }); return { url: t.url, tabId: t.id, text: r.text, elements: r.elements, omitted: r.omitted, chars: r.chars, tokens: r.tokens, ranked: !!goal }; }); break;
        case 'act': result = await actOnTab(p.action, tab); break;
        case 'extract': result = await actOnTab({ thought: 'Extract the table.', action: 'extract', target: typeof p.target === 'string' ? p.target : null, value: String(p.value ?? ''), requires_approval: false }, tab); break;
        case 'run_task':
          // A task is text. Anything else (an object stringified to "[object Object]") would reach the model as a task.
          if (typeof p.task !== 'string' || !p.task.trim()) throw Error('task must be a non-empty string');
          result = await runOnTab(p.task, tab, 'bridge', typeof p.maxSteps === 'number' ? p.maxSteps : undefined); break;
        default: throw Error(`unknown method ${req.method}`);
      }
      sock.send(JSON.stringify({ id: req.id, result }));
    } catch (err) {
      sock.send(JSON.stringify({ id: req.id, error: (err as Error).message }));
    }
  };
}

// The worker sleeps when idle; a ping keeps the socket (and the worker) alive while the bridge is up, and an alarm retries.
setInterval(() => { if (ws?.readyState === WebSocket.OPEN && bridgeUp) ws.send('{"ping":1}'); }, 20_000);
chrome.alarms.create('xarvis-bridge', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'xarvis-bridge') connectBridge(); });
chrome.runtime.onStartup.addListener(connectBridge);
chrome.runtime.onInstalled.addListener(connectBridge);
connectBridge();
