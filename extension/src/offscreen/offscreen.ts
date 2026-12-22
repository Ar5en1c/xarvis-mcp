// SPDX-License-Identifier: Apache-2.0
// Offscreen WebGPU host: loads youxai-webgpu (vendored, 0 B WASM) with the native MTP drafter and answers generate
// requests from the worker, and d1, the decision model that picks a control in live voice. Model files come from the
// local model server through an OPFS cache.
import { loadDecoder, isMtpSafetensors, Lfm3Engine, type DecoderEngine } from '../../vendor/youxai-webgpu/src/decoder/index.ts';
import type { GenerateReply, ModelStatus, OffscreenRequest, PickReply } from '../shared/messages.ts';
import { closedString } from '../live/pick.ts';
import { opfsFetch } from './opfsFetch.ts';
import { buildMessages, type ChatMsg } from '../contract/prompt.ts';

const MTP_HOT = 16_384;
const K = 2;
let engine: DecoderEngine | null = null;
let status: ModelStatus = { state: 'idle' };
let loading: Promise<ModelStatus> | null = null;
let busy = false;
/** Set by a cancel request: the person said stop, or said something that replaces what is being planned. */
let cancelled = false;
/** Prompt and reply of the last finished generation, for a follow-up turn that continues it. */
let lastIds: number[] | null = null;

function emit(s: Partial<ModelStatus>): void {
  status = { ...status, ...s };
  chrome.runtime.sendMessage({ to: 'worker', type: 'model-status', status }).catch(() => {});
}

const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, '0')).join('');

async function load(req: Extract<OffscreenRequest, { type: 'load' }>): Promise<ModelStatus> {
  if (engine) return status;
  const t0 = performance.now();
  let localBytes = 0;
  const net: typeof fetch = (input, init) => fetch(input, init);
  const mtpBase = req.mtpUrl.slice(0, req.mtpUrl.lastIndexOf('/') + 1);
  const cache = req.opfs ? opfsFetch([req.modelBase + '/', mtpBase], net, (n) => { localBytes += n; emit({ phase: 'download', loaded: localBytes }); }) : null;
  const get: typeof fetch = cache ? cache.fetch : net;
  try {
    emit({ state: 'loading', phase: 'weights', loaded: 0, error: undefined });
    const eng = await loadDecoder(req.modelBase, {
      maxContext: 4096, prefillChunk: 512, fetch: get,
      // Saved prompts: the fixed system prompt, and in live mode the page the last step already read.
      prefixCache: { maxSlots: 4, maxBytes: 256 * 1024 * 1024 },
      onProgress: (p) => emit({ phase: p.phase, loaded: p.loaded, total: p.total }),
    });
    emit({ phase: 'drafter' });
    const res = await get(req.mtpUrl);
    if (!res.ok) throw Error(`MTP drafter: HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const sha = hex(await crypto.subtle.digest('SHA-256', bytes));
    if (sha !== req.mtpSha256) throw Error(`MTP drafter SHA-256 mismatch: ${sha}`);
    if (!isMtpSafetensors(bytes)) throw Error('MTP drafter is not an MTP safetensors file');
    await eng.attachMtp(bytes, MTP_HOT);
    emit({ phase: 'compile' });
    await eng.warmup();
    engine = eng;
    await saveSystemPrompt(eng);
    const a = eng.adapterInfo;
    // fromOpfs only when nothing had to be downloaded: every model file was already complete in OPFS.
    emit({ state: 'ready', phase: 'ready', adapter: `${a.vendor} ${a.architecture} (${a.reduce})`.trim(), loadMs: Math.round(performance.now() - t0),
      fromOpfs: cache ? cache.stats.fromNet === 0 && cache.stats.reused.length > 0 : false, localBytes: cache ? cache.stats.fromNet : undefined,
      opfsReused: cache?.stats.reused, opfsDownloaded: cache?.stats.downloaded });
  } catch (e) {
    emit({ state: 'error', error: (e as Error).message });
  }
  return status;
}

let picker: Lfm3Engine | null = null;
let pickerLoading: Promise<ModelStatus> | null = null;
/** d1 is loaded after the planning model and never holds it up: until it is ready, or if it can't load, steps are planned as before. */
async function loadPicker(req: Extract<OffscreenRequest, { type: 'load-picker' }>): Promise<ModelStatus> {
  if (picker) return status;
  const t0 = performance.now(), base = req.url.slice(0, req.url.lastIndexOf('/') + 1);
  emit({ picker: { state: 'loading' } });
  try {
    const get = req.opfs ? opfsFetch([base], (i, o) => fetch(i, o), () => {}).fetch : undefined;
    const e = await Lfm3Engine.loadGguf(req.url, { maxContext: 2048, fetch: get });
    const q = (n: number) => ({ state: { page: '', 'the person said': 'open the first page' }, instructions: 'Which control on the page does the person want to use first?', options: Array.from({ length: n }, (_, i) => ({ key: `e${i + 1}`, description: `link "page ${i + 1}"` })) });
    await e.decide(q(4)); await e.decide(q(30)); // compile the kernels now, for a short and a usual length
    picker = e;
    emit({ picker: { state: 'ready', loadMs: Math.round(performance.now() - t0), bufferMB: Math.round(e.bufferBytes / 1e6) } });
  } catch (e) {
    emit({ picker: { state: 'error', error: (e as Error).message } });
  }
  return status;
}

async function pick(req: Extract<OffscreenRequest, { type: 'pick' }>): Promise<PickReply> {
  const no = (error: string): PickReply => ({ ok: false, choice: '', p: 0, ms: 0, error });
  if (!picker) return no('picker not loaded');
  if (busy) return no('model busy');
  busy = true; cancelled = false;
  try {
    const a = await picker.decide(req.question);
    return cancelled ? no('cancelled') : { ok: true, choice: a.choice, p: a.probabilities[a.choice], ms: Math.round(a.ms), promptTokens: a.promptTokens };
  } catch (e) { return no((e as Error).message); } finally { busy = false; }
}

/**
 * Every prompt starts with the same system text, so its state is computed once and restored for each step. A recurrent
 * model can only restore a prefix it saved at exactly that length: the shared part is found by comparing two prompts.
 */
let systemTokens = 0;
async function saveSystemPrompt(eng: DecoderEngine): Promise<void> {
  const ids = (task: string) => eng.tok.encodePrompt(buildMessages(task, 1, 12, [], ''), { escapeSpecialTokens: true });
  const a = ids('open the page'), b = ids('Fill 3 fields');
  let n = 0;
  while (n < a.length && a[n] === b[n]) n++;
  // Through the drafter's own path, so the saved state also holds the drafter's rows and later steps still draft.
  for await (const _ of eng.generateIds(a.slice(0, n), { maxNewTokens: 1, draft: K, drafter: 'mtp', pinPrefix: true })) break;
  systemTokens = n;
}

/** The part of a read-ahead prompt that does not depend on the task: up to where the last message's text starts. */
function sharedStart(eng: DecoderEngine, messages: ChatMsg[]): number {
  const last = messages[messages.length - 1];
  // The last message starts with the task, or with more of the page when the page did not fit: nothing of it is shared.
  const ids = (t: string) => eng.tok.encodePrompt([...messages.slice(0, -1), { ...last, content: t }], { escapeSpecialTokens: true });
  const a = ids('TASK: open the page'), b = ids('Also on the page');
  let n = 0;
  while (n < a.length && a[n] === b[n]) n++;
  return n;
}

/** Contract key spans in canonical compact form: {"thought":" ... ,"action":" ... ,"target": ... ,"value":" ... ,"requires_approval": */
let tpCache: { open: number[]; afterComma: number[][] } | null = null;
function teleport(): { open: number[]; afterComma: number[][] } {
  if (tpCache) return tpCache;
  const enc = (t: string) => engine!.tok.encode(t);
  tpCache = { open: enc('{"thought":"'), afterComma: ['"action":"', '"target":', '"value":"', '"requires_approval":'].map(enc) };
  return tpCache;
}

async function generate(req: Extract<OffscreenRequest, { type: 'generate' }>): Promise<GenerateReply> {
  if (!engine) return { ok: false, text: '', tokens: 0, tps: 0, ttftMs: 0, ms: 0, tau: null, stop: '', error: 'model not loaded' };
  if (busy) return { ok: false, text: '', tokens: 0, tps: 0, ttftMs: 0, ms: 0, tau: null, stop: '', error: 'model busy' };
  busy = true; cancelled = false;
  try {
    // Page text is untrusted: control token strings inside user content are neutralized before tokenizing.
    const fresh = engine.tok.encodePrompt(req.messages, { escapeSpecialTokens: true });
    // continueWith: one more user turn on the exact tokens of the last reply, so only that turn has to be read.
    const turn = req.continueWith !== undefined && lastIds ? engine.tok.encodePrompt([{ role: 'system', content: '' }, { role: 'user', content: req.continueWith }], { escapeSpecialTokens: true }) : null;
    const ids = turn && lastIds ? [...lastIds, ...engine.tok.encode('<|im_end|>\n'), ...turn.slice(engine.tok.encode('<|im_start|>system\n<|im_end|>\n').length)] : fresh;
    if (req.replyStart) ids.push(...engine.tok.encode(req.replyStart));
    // structured: the contract's keys are forced in canonical compact form (engine JSON teleport). The engine runs that
    // path without a drafter, so it is the repair turn's mode, not the default.
    const tp = req.structured ? teleport() : null;
    const opts = tp ? { draft: 0, teleport: tp } : req.turbo ? { draft: K, drafter: 'mtp' as const } : { draft: 0 };
    engine.lastEagleStats = null;
    // A follow-up extends this exact prompt, so all of it is kept. A page read ahead is kept up to where the task will go.
    const save = req.readAhead ? { savePrefix: true, savePrefixTokens: sharedStart(engine, req.messages) } : req.keepPage ? { savePrefix: true } : { savePrefix: false };
    const t0 = performance.now();
    const times: number[] = [];
    const out: number[] = [];
    let text = '';
    for await (const ch of engine.generateIds(ids, { maxNewTokens: req.maxNewTokens, jsonMode: req.replyStart ? false : req.jsonMode ?? true, ...opts, ...save })) {
      times.push(performance.now() - t0);
      out.push(ch.token);
      text = ch.text;
      if (cancelled || (req.replyStart && closedString(text) !== null)) break;
    }
    if (req.replyStart) text = closedString(text) ?? '';
    if (cancelled) return { ok: false, text: '', tokens: times.length, tps: 0, ttftMs: 0, ms: performance.now() - t0, tau: null, stop: 'cancelled', error: 'cancelled' };
    lastIds = req.replyStart ? null : [...ids, ...out];
    const n = times.length;
    const tps = n > 1 ? ((n - 1) / (times[n - 1] - times[0])) * 1000 : 0;
    const st = engine.lastEagleStats as { tokens: number; passes: number } | null;
    const idsSha256 = hex(await crypto.subtle.digest('SHA-256', new Uint32Array(out)));
    return { ok: true, text, tokens: n, tps, ttftMs: n ? times[0] : 0, ms: performance.now() - t0, tau: st && st.passes ? st.tokens / st.passes : null, stop: engine.lastStopReason ?? '', idsSha256,
      promptTokens: ids.length, reusedTokens: engine.lastReusedTokens, systemTokens, draftOff: engine.lastMtpInfo?.fallback ?? undefined,
      mode: tp ? 'structured' : req.turbo ? 'mtp' : 'plain' };
  } catch (e) {
    return { ok: false, text: '', tokens: 0, tps: 0, ttftMs: 0, ms: 0, tau: null, stop: '', error: (e as Error).message };
  } finally { busy = false; }
}

chrome.runtime.onMessage.addListener((msg: OffscreenRequest, sender, reply) => {
  if (sender.id !== chrome.runtime.id || msg?.to !== 'offscreen') return false;
  if (msg.type === 'status') { reply(status); return false; }
  if (msg.type === 'load') { loading ??= load(msg).finally(() => { loading = null; }); loading.then(reply); return true; }
  if (msg.type === 'cancel') { cancelled = busy; reply({ cancelled: busy }); return false; }
  if (msg.type === 'generate') { generate(msg).then(reply); return true; }
  if (msg.type === 'load-picker') { pickerLoading ??= loadPicker(msg).finally(() => { pickerLoading = null; }); pickerLoading.then(reply); return true; }
  if (msg.type === 'pick') { pick(msg).then(reply); return true; }
  return false;
});
