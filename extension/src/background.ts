// SPDX-License-Identifier: Apache-2.0
// Service worker: one control surface for humans (side panel) and local agents (bridge WebSocket on 127.0.0.1).
// Owns the agent loop, the approval gate, the offscreen WebGPU host and the content script plumbing.
import type { Action, SnapshotIndex } from './contract/contract.ts';
import { runTask, type ApprovalCard, type PageSnapshot, type Picked, type RunResult, type StepRecord } from './agent/loop.ts';
import { actWithGate } from './agent/actgate.ts';
import type { AgentEvent, ContentRequest, GenerateReply, ModelStatus, PickReply, SnapshotReply } from './shared/messages.ts';
import { buildMessages, type ChatMsg } from './contract/prompt.ts';
import type { RunOptions, Turn } from './agent/loop.ts';
import { LiveSession } from './live/session.ts';
import type { Reflex } from './live/intent.ts';
import { isPick, optionQuestion, PICK_MIN, PICK_SURE, pickedAction, pickQuestion, valueStart, type PickQuestion } from './live/pick.ts';
import { answersNumbers } from './live/spoken.ts';

const BRIDGE_URL = 'ws://127.0.0.1:17890';
const DEFAULTS = {
  modelBase: 'http://127.0.0.1:17891/model',
  mtpUrl: 'http://127.0.0.1:17891/mtp/mtp-q4-hot16k.safetensors',
  mtpSha256: '034563b4ec7dfcc89040cf872722b9231e0f74e39f2b31791c93feb1ff8e6590',
  opfs: true,
  turbo: true,
  maxSteps: 12,
  maxNewTokens: 96,
  /** Answer follow-up steps on a page the model already read with one short turn instead of the whole prompt. */
  fastTurns: true,
  /** Live voice: Liquid's d1 picks the first control of a command. Loaded after the planning model, about 1.4 GB more GPU memory. */
  picker: true,
  pickerUrl: 'http://127.0.0.1:17891/pick/d1-2B-Q4_K_M.gguf',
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

async function snapshot(tabId: number, forBridge = false, opts: { goal?: string; maxTokens?: number; more?: string } = {}): Promise<SnapshotReply> {
  await waitForLoad(tabId);
  const r = await sendContent<SnapshotReply>(tabId, { to: 'content', type: 'snapshot', goal: opts.goal, maxTokens: opts.maxTokens, more: opts.more });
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
    const r = await sendContent<{ ok: boolean; detail: string; repaired?: boolean; data?: unknown; needsApproval?: boolean; option?: string }>(tabId, { to: 'content', type: 'execute', action, approved, approvedLabel: approved ? card?.label : undefined, approvedOption: approved ? card?.option : undefined, approvedCtx: approved ? card?.ctx : undefined, approvedDestructive: approved ? card?.destructive : undefined, approvedShown: approved ? card?.shown : undefined, approvedUrl: approved ? card?.url : undefined, gen });
    return r ?? { ok: false, detail: 'no reply from the page' };
  } catch (e) {
    // A click that navigates tears down the content script before it can answer.
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const t = await chrome.tabs.get(tabId).catch(() => null);
      // A slow site shows its new address late, but the tab is already loading it.
      if (t && (t.url !== url0 || t.status === 'loading')) return { ok: true, detail: 'navigated' };
    }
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

async function loadPicker(): Promise<void> {
  const s = await settings();
  if (!s.picker || model.state !== 'ready' || (model.picker && model.picker.state !== 'error')) return;
  await chrome.runtime.sendMessage({ to: 'offscreen', type: 'load-picker', url: s.pickerUrl, opfs: s.opfs });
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

/** A page read before its task is known. The model's own question stands before the task, so the page comes first and can be kept. */
const READY = '{"thought":"No task was given yet.","action":"ask_user","target":null,"value":"What should I do on this page?","requires_approval":false}';
const aheadMessages = (page: string, task: string, more?: string): ChatMsg[] => [...buildMessages('(the user will say it next)', 1, 12, [], page), { role: 'assistant', content: READY }, { role: 'user', content: `${more ? `Also on the page:\n${more}\n` : ''}TASK: ${task}` }];
let ahead: { page: string; done: Promise<unknown> } | null = null;
/** The model runs one request at a time; callers wait for the one before. */
let gpu: Promise<unknown> = Promise.resolve();
const inTurn = <T>(fn: () => Promise<T>): Promise<T> => { const p = gpu.then(fn, fn); gpu = p.catch(() => {}); return p; };

async function readPageAhead(page: string): Promise<void> {
  if (model.state !== 'ready' || ahead?.page === page) return;
  const mine = { page, done: inTurn(() => chrome.runtime.sendMessage({ to: 'offscreen', type: 'generate', messages: aheadMessages(page, ''), maxNewTokens: 1, turbo: true, readAhead: true })) };
  ahead = mine;
  const r = await mine.done as GenerateReply | undefined;
  if (!r?.ok && ahead === mine) ahead = null;
}

/** The first reply to a task, asked for before the sentence was final. Used only if the task and the page turn out the same. */
let primed: { key: string; reply?: Promise<GenerateReply | undefined>; pick?: Promise<Picked | null> } | null = null;
const primeKey = (task: string, page: string, more?: string): string => JSON.stringify([task, page, more ?? '']);
async function primeTask(task: string): Promise<void> {
  if (model.state !== 'ready' || busy || run || pending.size) return;
  const p = await whenFree('look', () => lookNow(task));
  const key = primeKey(task, p.text, p.more);
  if (primed?.key === key) return;
  if (model.picker?.state === 'ready' && isPick(task)) { dropPrimed(); primed = { key, pick: pickNow(task, p).catch(() => null) }; return; }
  if (ahead?.page !== p.text) return;
  dropPrimed();
  const s = await settings();
  primed = { key, reply: inTurn(() => chrome.runtime.sendMessage({ to: 'offscreen', type: 'generate', messages: aheadMessages(p.text, task, p.more), maxNewTokens: s.maxNewTokens, turbo: s.turbo, keepPage: true })) as Promise<GenerateReply | undefined> };
}
function dropPrimed(): void { if (primed) { primed = null; chrome.runtime.sendMessage({ to: 'offscreen', type: 'cancel' }).catch(() => {}); } }

async function generate(messages: ChatMsg[], o: { structured?: boolean; turn?: Turn } = {}): Promise<GenerateReply> {
  const t = o.turn, hit = primed && t && t.step === 1 && t.follow === undefined && primed.key === primeKey(t.task, t.page, t.more) ? primed : null;
  if (hit?.reply) { primed = null; const r = await hit.reply; if (r?.ok) return r; } else dropPrimed();
  return inTurn(() => generateNow(messages, o));
}
async function generateNow(messages: ChatMsg[], o: { structured?: boolean; turn?: Turn }): Promise<GenerateReply> {
  if (model.state !== 'ready') { const st = await loadModel(); if (st.state !== 'ready') throw Error(`model not ready: ${st.error ?? st.state}`); }
  const s = await settings();
  const t = s.fastTurns ? o.turn : undefined;
  const fast = !t ? {} : t.follow !== undefined ? { continueWith: t.follow, keepPage: true } : { keepPage: true };
  // The first step of a task on the page that was read while the person was talking.
  const msgs = t && t.step === 1 && t.follow === undefined && ahead?.page === t.page ? aheadMessages(t.page, t.task, t.more) : messages;
  const r: GenerateReply = await chrome.runtime.sendMessage({ to: 'offscreen', type: 'generate', messages: msgs, maxNewTokens: s.maxNewTokens, turbo: s.turbo, structured: o.structured === true, ...fast });
  if (!r?.ok) throw Error(r?.error ?? 'generate failed');
  return r;
}

/** One question to d1. Null when it can't answer or is more likely wrong than right. */
async function ask(question: PickQuestion | null): Promise<PickReply | null> {
  if (!question) return null;
  const r: PickReply | undefined = await inTurn(() => chrome.runtime.sendMessage({ to: 'offscreen', type: 'pick', question }));
  return r?.ok && r.p >= PICK_MIN ? r : null;
}
/** The first control of a command from d1, and what to do with it: the option of a menu from d1 too, text to type from the planning model. */
async function pickNow(task: string, page: PageSnapshot): Promise<Picked | null> {
  const t0 = performance.now(), a = await ask(pickQuestion(task, page));
  const act = a && pickedAction(task, a.choice, page);
  if (!a || !act) return null;
  let value = act.value, p = a.p, ends = act.ends;
  const entry = page.index[a.choice];
  if (act.action === 'select') {
    const o = await ask(optionQuestion(task, entry));
    if (!o) return null;
    value = o.choice; p = Math.min(p, o.p); ends = answersNumbers(task, entry.label, value);
  } else if (value === null) {
    const messages = ahead?.page === page.text ? aheadMessages(page.text, task, page.more) : buildMessages(task, 1, 12, [], page.more ? `${page.text}\n${page.more}` : page.text);
    const r: GenerateReply | undefined = await inTurn(() => chrome.runtime.sendMessage({ to: 'offscreen', type: 'generate', messages, maxNewTokens: 48, turbo: true, replyStart: valueStart(a.choice) }));
    if (!r?.ok || !r.text.trim()) return null;
    value = r.text;
  }
  return { action: { thought: `Picked by d1, ${Math.round(p * 100)}% sure.`, action: act.action, target: a.choice, value: value ?? '', requires_approval: false }, p, ms: Math.round(performance.now() - t0), sure: p >= PICK_SURE, ends };
}
async function pickStep(task: string, page: PageSnapshot): Promise<Picked | null> {
  if (model.picker?.state !== 'ready') return null;
  const hit = primed?.pick && primed.key === primeKey(task, page.text, page.more) ? primed.pick : null;
  if (hit) { primed = null; return hit; }
  dropPrimed();
  return pickNow(task, page);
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

interface RunOpts extends RunOptions { stopped?: () => boolean; live?: boolean }
function runOnTab(task: string, tabHint: string | undefined, source: 'panel' | 'bridge', maxSteps?: number, o: RunOpts = {}) {
  return exclusive('task', () => runOnTabInner(task, tabHint, source, maxSteps, o));
}

async function runOnTabInner(task: string, tabHint: string | undefined, source: 'panel' | 'bridge', maxSteps: number | undefined, o: RunOpts) {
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
      snapshot: async () => { const r = await snapshot(tabId, false, o.live ? { more: task } : { goal: task }); gen = r.gen; return { text: r.text, index: r.index, more: r.more }; },
      pick: o.live ? pickStep : undefined,
      generate: async (m, g0) => { const g = await generate(m, g0); perf.tokens += g.tokens; perf.genMs += g.ms; perf.tpsSum += g.tps; perf.gens++; return g; },
      execute: (a, approved, card) => executeOn(tabId, a, approved, card && { ...card, url: approvedUrl }, gen),
      requestApproval: async (a, card) => { approvedUrl = (await chrome.tabs.get(tabId)).url; return requestApproval(id, a, card, approvedUrl ?? '', source); },
      onStep: (r) => {
        run?.steps.push(r);
        emit({ type: 'step', runId: id, step: r.step, thought: r.action?.thought ?? '', action: r.action, label: r.label, outcome: r.outcome, tps: r.tps, tokens: r.tokens, ttftMs: r.ttftMs, repaired: r.repaired, approvalForced: r.approvalForced, detail: r.detail, pick: r.pick });
      },
      shouldStop: () => run?.id !== id || run.stop || o.stopped?.() === true,
    }, Math.max(1, Math.min(40, Math.floor(maxSteps ?? s.maxSteps))), o);
  } catch (e) {
    // A stop cancels the model mid reply, which reaches here as an error; it is a stop, not a failure.
    result = { status: o.stopped?.() || run?.stop ? 'stopped' : 'error', summary: (e as Error).message, steps: run?.steps ?? [], extracted: [] };
  } finally {
    if (run?.id === id) run = null;
  }
  emit({ type: 'run-end', runId: id, status: result.status, summary: result.summary });
  return { runId: id, ...result, perf: { tokens: perf.tokens, meanTps: perf.gens ? perf.tpsSum / perf.gens : 0, genMs: Math.round(perf.genMs), generations: perf.gens } };
}

// ------------------------------------------------------------------ live voice
/** The tab a spoken "open" sent somewhere: the next command is about the new page, so it waits until the tab has it. */
let opening: number | null = null;
async function arrived(): Promise<void> {
  const id = opening; opening = null;
  for (let i = 0; id !== null && i < 200; i++) {
    const t = await chrome.tabs.get(id).catch(() => null);
    if (!t || (!t.pendingUrl && isWeb(t.url))) return;
    await new Promise((r) => setTimeout(r, 25));
  }
}
/** A plain spoken command, done by the browser or the page with no model. Clicks go through the same executor and its checks. */
async function doReflex(r: Reflex): Promise<{ ok: boolean; detail: string }> {
  if (r.kind === 'new_tab') { await chrome.tabs.create({}); return { ok: true, detail: 'opened' }; }
  await arrived();
  const tab = await targetTab().catch(() => null);
  if (r.kind === 'open' || r.kind === 'search') {
    const url = r.kind === 'open' ? r.url : `https://www.google.com/search?q=${encodeURIComponent(r.query)}`;
    const active = (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
    const t = active && !active.url?.startsWith('chrome-extension:') ? active : tab;
    const to = t?.id === undefined ? await chrome.tabs.create({ url }) : await chrome.tabs.update(t.id, { url, active: true });
    opening = to?.id ?? null;
    await new Promise((res) => setTimeout(res, 150)); // let the tab leave its old page before anyone waits for "complete"
    return { ok: true, detail: url };
  }
  if (!tab?.id) return { ok: false, detail: 'no web page is open' };
  const id = tab.id;
  if (r.kind === 'back' || r.kind === 'forward') return moveInHistory(id, r.kind);
  if (r.kind === 'reload') { await chrome.tabs.reload(id); return { ok: true, detail: 'reloaded' }; }
  if (r.kind === 'next_tab' || r.kind === 'prev_tab') {
    const all = (await chrome.tabs.query({ windowId: tab.windowId })).sort((a, b) => a.index - b.index);
    const at = all.findIndex((t) => t.id === id), to = all[(at + (r.kind === 'next_tab' ? 1 : all.length - 1)) % all.length];
    await chrome.tabs.update(to.id!, { active: true });
    return { ok: true, detail: to.title ?? '' };
  }
  if (r.kind === 'scroll') return sendContent(id, { to: 'content', type: 'scroll', dir: r.dir });
  // The ids are from the look the session just took; the page refuses them if anything took another since.
  const x = await executeOn(id, { thought: 'Spoken command.', action: 'click', target: r.target, value: '', requires_approval: false }, false, undefined, liveGen);
  leaving = x.ok && x.detail === 'navigated' ? { id, url: tab.url ?? '', at: Date.now() } : null;
  return x;
}

/** The page a spoken click is leaving: "go back" right after it has to wait until the new page is in the tab's history. */
let leaving: { id: number; url: string; at: number } | null = null;
/**
 * Back and forward from inside the page. Chrome's own back skips pages nobody clicked on by hand, and clicks made here
 * don't count as that, so tabs.goBack would jump over them. It stays as the way out for pages with no content script.
 */
async function moveInHistory(id: number, dir: 'back' | 'forward'): Promise<{ ok: boolean; detail: string }> {
  const url = async (): Promise<string> => (await chrome.tabs.get(id)).url ?? '';
  const from = leaving; leaving = null;
  if (from?.id === id && Date.now() - from.at < 4000) for (let i = 0; i < 80 && await url() === from.url; i++) await new Promise((r) => setTimeout(r, 25));
  const at = await url(), done = { ok: true, detail: `went ${dir}` };
  await sendContent(id, { to: 'content', type: 'history', dir }).catch(() => {});
  for (let i = 0; i < 40; i++) { const t = await chrome.tabs.get(id); if (t.url !== at || t.status === 'loading') return done; await new Promise((r) => setTimeout(r, 25)); }
  await (dir === 'back' ? chrome.tabs.goBack(id) : chrome.tabs.goForward(id));
  return done;
}

/** Live work waits its turn for a moment instead of failing: a look and a read-ahead can overlap by a few milliseconds. */
async function whenFree<T>(what: string, fn: () => Promise<T>): Promise<T> {
  for (let i = 0; i < 80 && busy && !run && !pending.size; i++) await new Promise((r) => setTimeout(r, 25));
  return exclusive(what, fn);
}

/** Short names on the page for the recognizer to expect. Never a destructive one: a page must not make those easier to hear. */
function pageWords(index: SnapshotIndex): string[] {
  const out = new Set<string>();
  for (const e of Object.values(index)) {
    if (e.risk) continue;
    for (const t of [e.label, ...(e.opts ?? []).slice(0, 12)]) { const w = t.replace(/[^\p{L}\p{N}$%&.' -]+/gu, ' ').replace(/\s+/g, ' ').trim(); if (w.length > 2 && w.split(' ').length <= 5) out.add(w); }
    if (out.size >= 80) break;
  }
  return [...out];
}

let liveGen: string | undefined;
async function lookNow(more?: string): Promise<{ text: string; index: SnapshotIndex; more?: string }> {
  await arrived();
  const t = await targetTab();
  const r = await snapshot(t.id!, false, { more });
  liveGen = r.gen;
  if (more === undefined) emit({ type: 'live-words', words: pageWords(r.index) });
  return { text: r.text, index: r.index, more: r.more };
}

let live: LiveSession | null = null;
function startLive(): void {
  if (live) return;
  live = new LiveSession({
    look: (command) => whenFree('look', () => lookNow(command)),
    prime: (task) => { primeTask(task).catch(() => {}); },
    reflex: (r) => whenFree('command', () => doReflex(r)),
    run: async (task, o, stopped) => { for (let i = 0; i < 80 && busy; i++) await new Promise((r) => setTimeout(r, 25)); return runOnTab(task, undefined, 'panel', undefined, { ...o, stopped, live: true }); },
    cancel: () => { primed = null; chrome.runtime.sendMessage({ to: 'offscreen', type: 'cancel' }).catch(() => {}); },
    rejectApproval: () => { const ids = [...pending.keys()]; for (const id of ids) decide(id, false); return ids.length > 0; },
    approvalOpen: () => pending.size > 0,
    readAhead: async () => { if (busy || run || pending.size) return; const p = await exclusive('look', () => lookNow()); await readPageAhead(p.text); },
    emit, now: () => performance.now(),
    later: (ms, fn) => { const h = setTimeout(fn, ms); return () => clearTimeout(h); },
  });
  emit({ type: 'live-state', state: 'listening' });
  loadModel().then(async () => { aheadSoon(); await loadPicker(); }).catch(() => {});
}
function stopLive(): void { live?.off(); live = null; }

/** The page changed or another tab came forward: read it again once it has settled, if nothing is running. */
let aheadTimer: ReturnType<typeof setTimeout> | undefined;
function aheadSoon(): void {
  if (!live) return;
  clearTimeout(aheadTimer);
  aheadTimer = setTimeout(async () => { if (live && !live.busy && !busy && !run && !pending.size) { const p = await exclusive('look', () => lookNow()).catch(() => null); if (p) await readPageAhead(p.text).catch(() => {}); } }, 250);
}
chrome.tabs.onActivated.addListener(aheadSoon);
chrome.tabs.onUpdated.addListener((_id, info, tab) => { if (tab.active && info.status === 'complete') aheadSoon(); });

/** One action from an agent: verified against the tab's latest snapshot, gated, executed. */
function actOnTab(raw: unknown, tabHint?: string) {
  return exclusive('action', () => actOnTabInner(raw, tabHint));
}

async function actOnTabInner(raw: unknown, tabHint?: string) {
  const tab = await targetTab(tabHint);
  const tabId = tab.id!;
  const { result, consumed } = await actWithGate(raw, bridgeSnap?.tabId === tabId ? bridgeSnap : null, {
    url: async () => (await chrome.tabs.get(tabId)).url,
    snapshot: async () => { const r = await snapshot(tabId, true); return { index: r.index, gen: r.gen }; },
    execute: (a, approved, card, gen) => executeOn(tabId, a, approved, card, gen),
    requestApproval: (a, card) => requestApproval('bridge', a, card, card.url ?? '', 'bridge'),
  });
  if (consumed) bridgeSnap = null; // the page changed; the next act verifies against a new snapshot
  return result;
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
  port.onDisconnect.addListener(() => { panels.delete(port); if (!panels.size) stopLive(); });
  port.postMessage({ type: 'model', status: model } satisfies AgentEvent);
  port.postMessage({ type: 'bridge', connected: bridgeUp } satisfies AgentEvent);
  for (const p of pending.values()) port.postMessage(p.ev);
  port.onMessage.addListener(async (m: { type: string; task?: string; approvalId?: string; approved?: boolean; token?: string; text?: string; final?: boolean }) => {
    if (m.type === 'ping') return;
    if (m.type === 'run' && m.task) runOnTab(m.task, undefined, 'panel').catch((e) => port.postMessage({ type: 'run-end', runId: '', status: 'error', summary: (e as Error).message }));
    if (m.type === 'stop') { if (live) live.stop(); if (run) run.stop = true; }
    if (m.type === 'live-start') startLive();
    if (m.type === 'live-stop') stopLive();
    if (m.type === 'live-hear' && typeof m.text === 'string') live?.hear(m.text.slice(0, 1000), m.final === true);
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
