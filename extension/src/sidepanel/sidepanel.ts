// SPDX-License-Identifier: Apache-2.0
// Human side panel: type a task, watch each local step, approve or reject destructive steps.
import type { AgentEvent } from '../shared/messages.ts';
import { hush, listen, MicBlocked, say } from '../live/listen.ts';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const port = chrome.runtime.connect({ name: 'xarvis-panel' });
setInterval(() => port.postMessage({ type: 'ping' }), 20_000);

/** Approvals wait in order; the card always shows the oldest one, so its text never changes under the cursor. */
const queue: Extract<AgentEvent, { type: 'approval' }>[] = [];
let currentApproval: string | null = null;
function showApproval(): void {
  const ev = queue[0];
  // A new card arms its buttons after a short pause, so a click meant for the previous card can't approve this one.
  if (ev && ev.approvalId !== currentApproval) {
    for (const b of ['approve', 'reject']) $<HTMLButtonElement>(b).disabled = true;
    setTimeout(() => { for (const b of ['approve', 'reject']) $<HTMLButtonElement>(b).disabled = false; }, 600);
  }
  currentApproval = ev?.approvalId ?? null;
  $('approval').hidden = !ev;
  if (!ev) return;
  $('approval').dataset.destructive = String(ev.destructive);
  $('apSource').textContent = `${ev.destructive ? 'destructive element' : 'the model asked'}${ev.source === 'bridge' ? ', requested by a local agent' : ''}${queue.length > 1 ? `, ${queue.length - 1} more waiting` : ''}`;
  $('apWhat').textContent = `${ev.action.action} ${ev.action.target ?? ''} "${ev.label}"${ev.action.value ? ` value "${ev.action.value}"` : ''}${ev.option ? `, clicks "${ev.option}"` : ''}${ev.ctx ? `, in "${ev.ctx}"` : ''}`;
  $('apUrl').textContent = ev.url;
}
let running = false;

/** Set while the mic is on: turns it off. */
let micOff: (() => void) | null = null;
let expectWords: ((w: string[]) => void) | null = null;
const LIVE_TEXT = { listening: 'Listening', acting: 'Doing it', thinking: 'Working on it', asking: 'Waiting for your answer', off: 'Mic off' } as const;
function showLive(state: keyof typeof LIVE_TEXT, detail?: string): void {
  $('live').dataset.state = state;
  $('liveState').textContent = detail || LIVE_TEXT[state];
}
function actLi(ev: Extract<AgentEvent, { type: 'live-act' }>): HTMLLIElement {
  const li = document.createElement('li'); li.className = ev.ok ? 'ok' : 'bad';
  const top = document.createElement('div'); top.className = 'step-top';
  const act = document.createElement('span'); act.className = 'act'; act.textContent = ev.what;
  const meta = document.createElement('span'); meta.className = 'meta'; meta.textContent = `${ev.ms} ms, no model`;
  top.append(act, meta);
  const out = document.createElement('div'); out.className = 'out'; out.textContent = ev.detail;
  li.append(top, out);
  return li;
}
async function toggleMic(): Promise<void> {
  if (micOff) { micOff(); return; }
  const b = $<HTMLButtonElement>('mic'); b.disabled = true;
  $('micAllow').hidden = true;
  try {
    const l = await listen({
      onText: (text, final) => port.postMessage({ type: 'live-hear', text, final }),
      onState: (s, detail) => {
        if (s === 'installing') showLive('off', 'Installing Chrome\'s on-device speech, once');
        if (s === 'off') { micOff = null; expectWords = null; hush(); port.postMessage({ type: 'live-stop' }); b.setAttribute('aria-pressed', 'false'); b.textContent = 'Talk to this page'; showLive('off', detail); }
      },
    });
    micOff = l.off; expectWords = l.expect;
    $('steps').replaceChildren(); $('result').hidden = true;
    port.postMessage({ type: 'live-start' });
    b.setAttribute('aria-pressed', 'true'); b.textContent = 'Turn mic off';
  } catch (e) {
    $('micAllow').hidden = !(e instanceof MicBlocked);
    showLive('off', (e as Error).message);
  } finally { b.disabled = false; }
}

function setRunning(on: boolean): void {
  running = on;
  $<HTMLButtonElement>('run').disabled = on;
  $<HTMLButtonElement>('stop').disabled = !on;
}

function stepLi(ev: Extract<AgentEvent, { type: 'step' }>): HTMLLIElement {
  const li = document.createElement('li');
  const bad = ev.outcome.startsWith('failed') || ev.outcome.startsWith('invalid') || ev.outcome.startsWith('rejected');
  li.className = bad ? 'bad' : ev.outcome.includes('approved') ? 'gate' : 'ok';
  const top = document.createElement('div'); top.className = 'step-top';
  const act = document.createElement('span'); act.className = 'act';
  act.textContent = ev.action ? `${ev.step}. ${ev.action.action}${ev.action.target ? ' ' + ev.action.target : ''}` : `${ev.step}. invalid`;
  const tgt = document.createElement('span'); tgt.className = 'tgt';
  tgt.textContent = ev.label || (ev.action?.value ? `"${ev.action.value}"` : '');
  const meta = document.createElement('span'); meta.className = 'meta';
  meta.textContent = ev.pick ? `picked, ${Math.round(ev.pick.p * 100)}% sure, ${(ev.pick.ms / 1000).toFixed(1)} s` : `${ev.tps.toFixed(1)} tok/s${ev.repaired ? ' repaired' : ''}`;
  top.append(act, tgt, meta);
  const th = document.createElement('div'); th.className = 'thought'; th.textContent = ev.thought;
  const out = document.createElement('div'); out.className = 'out';
  out.textContent = `${ev.outcome}${ev.detail && ev.detail !== ev.outcome ? ' | ' + ev.detail.slice(0, 120) : ''}${ev.approvalForced ? ' | approval forced by code' : ''}`;
  li.append(top, th, out);
  return li;
}

port.onMessage.addListener((ev: AgentEvent) => {
  if (ev.type === 'model') {
    const s = ev.status;
    const el = $('model');
    el.dataset.state = s.state;
    const pct = s.total ? ` ${Math.round(((s.loaded ?? 0) / s.total) * 100)}%` : s.loaded ? ` ${(s.loaded / 1e6).toFixed(0)} MB` : '';
    el.textContent = s.state === 'loading' ? `model: ${s.phase ?? 'loading'}${pct}` : `model: ${s.state}`;
    $('loadRow').hidden = s.state === 'ready';
    $<HTMLButtonElement>('load').disabled = s.state === 'loading';
    $('loadInfo').textContent = s.state === 'error' ? s.error ?? '' : s.state === 'ready' ? '' : 'Qwen3.5 2B, 4 bit, WebGPU, native MTP drafter. Read from 127.0.0.1.';
    if (s.state === 'ready') el.title = `${s.adapter ?? ''} loaded in ${((s.loadMs ?? 0) / 1000).toFixed(1)} s${s.fromOpfs ? ' from OPFS' : ''}`;
  } else if (ev.type === 'bridge') {
    $('bridge').dataset.state = ev.connected ? 'on' : 'off';
    $('bridge').textContent = `bridge: ${ev.connected ? 'on' : 'off'}`;
  } else if (ev.type === 'live-state') {
    showLive(ev.state);
  } else if (ev.type === 'live-words') {
    expectWords?.(ev.words);
  } else if (ev.type === 'live-heard') {
    const h = $('heard'); h.hidden = false; h.textContent = ev.text; h.dataset.final = String(ev.final);
  } else if (ev.type === 'live-act') {
    if (ev.what === 'stop') hush();
    $('steps').append(actLi(ev));
  } else if (ev.type === 'live-say') {
    $('heard').hidden = false; $('heard').textContent = ev.text; $('heard').dataset.final = 'true';
    say(ev.text);
  } else if (ev.type === 'run-start') {
    if (!micOff) $('steps').replaceChildren();
    $('result').hidden = true;
    $('perf').textContent = ev.source === 'bridge' ? 'agent task' : '';
    setRunning(true);
  } else if (ev.type === 'step') {
    $('steps').append(stepLi(ev));
    if (!ev.pick) $('perf').textContent = `${ev.tps.toFixed(1)} tok/s, ${ev.tokens} tok, ttft ${Math.round(ev.ttftMs)} ms`;
  } else if (ev.type === 'run-end') {
    setRunning(false);
    const r = $('result'); r.hidden = false;
    r.textContent = `${ev.status}: ${ev.summary}`;
  } else if (ev.type === 'approval') {
    if (!queue.some((q) => q.approvalId === ev.approvalId)) queue.push(ev);
    if (micOff) say(`Check this one: ${ev.option ?? ev.label}. Click approve, or say no.`);
    showApproval();
  } else if (ev.type === 'approval-closed') {
    const i = queue.findIndex((q) => q.approvalId === ev.approvalId);
    if (i >= 0) queue.splice(i, 1);
    showApproval();
  }
});

$('taskForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const task = $<HTMLTextAreaElement>('task').value.trim();
  if (task && !running) port.postMessage({ type: 'run', task });
});
$('pair').addEventListener('click', () => {
  const token = $<HTMLInputElement>('bridgeToken').value.trim();
  if (token) { port.postMessage({ type: 'pair', token }); $<HTMLInputElement>('bridgeToken').value = ''; }
});
$('mic').addEventListener('click', () => { void toggleMic(); });
$('micAllow').addEventListener('click', () => { void chrome.tabs.create({ url: chrome.runtime.getURL('mic.html') }); });
$('stop').addEventListener('click', () => port.postMessage({ type: 'stop' }));
$('load').addEventListener('click', () => port.postMessage({ type: 'load' }));
$('approve').addEventListener('click', () => { if (currentApproval) port.postMessage({ type: 'decide', approvalId: currentApproval, approved: true }); });
$('reject').addEventListener('click', () => { if (currentApproval) port.postMessage({ type: 'decide', approvalId: currentApproval, approved: false }); });
