// SPDX-License-Identifier: Apache-2.0
// Offscreen WebGPU host: loads youxai-webgpu (vendored at e3c2f7e, 0 B WASM) with the native MTP drafter and
// answers generate requests from the worker. Model files come from the local model server through an OPFS cache.
import { loadDecoder, isMtpSafetensors, type DecoderEngine } from '../../vendor/youxai-webgpu/src/decoder/index.ts';
import type { GenerateReply, ModelStatus, OffscreenRequest } from '../shared/messages.ts';
import { opfsFetch } from './opfsFetch.ts';

const MTP_HOT = 16_384;
const K = 2;
let engine: DecoderEngine | null = null;
let status: ModelStatus = { state: 'idle' };
let loading: Promise<ModelStatus> | null = null;
let busy = false;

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
  busy = true;
  try {
    // Page text is untrusted: control token strings inside user content are neutralized before tokenizing.
    const ids = engine.tok.encodePrompt(req.messages, { escapeSpecialTokens: true });
    // structured: the contract's keys are forced in canonical compact form (engine JSON teleport). The engine runs that
    // path without a drafter, so it is the repair turn's mode, not the default.
    const tp = req.structured ? teleport() : null;
    const opts = tp ? { draft: 0, teleport: tp } : req.turbo ? { draft: K, drafter: 'mtp' as const } : { draft: 0 };
    engine.lastEagleStats = null;
    const t0 = performance.now();
    const times: number[] = [];
    const out: number[] = [];
    let text = '';
    for await (const ch of engine.generateIds(ids, { maxNewTokens: req.maxNewTokens, jsonMode: req.jsonMode ?? true, ...opts })) {
      times.push(performance.now() - t0);
      out.push(ch.token);
      text = ch.text;
    }
    const n = times.length;
    const tps = n > 1 ? ((n - 1) / (times[n - 1] - times[0])) * 1000 : 0;
    const st = engine.lastEagleStats as { tokens: number; passes: number } | null;
    const idsSha256 = hex(await crypto.subtle.digest('SHA-256', new Uint32Array(out)));
    return { ok: true, text, tokens: n, tps, ttftMs: n ? times[0] : 0, ms: performance.now() - t0, tau: st && st.passes ? st.tokens / st.passes : null, stop: engine.lastStopReason ?? '', idsSha256,
      mode: tp ? 'structured' : req.turbo ? 'mtp' : 'plain' };
  } catch (e) {
    return { ok: false, text: '', tokens: 0, tps: 0, ttftMs: 0, ms: 0, tau: null, stop: '', error: (e as Error).message };
  } finally { busy = false; }
}

chrome.runtime.onMessage.addListener((msg: OffscreenRequest, sender, reply) => {
  if (sender.id !== chrome.runtime.id || msg?.to !== 'offscreen') return false;
  if (msg.type === 'status') { reply(status); return false; }
  if (msg.type === 'load') { loading ??= load(msg).finally(() => { loading = null; }); loading.then(reply); return true; }
  if (msg.type === 'generate') { generate(msg).then(reply); return true; }
  return false;
});
