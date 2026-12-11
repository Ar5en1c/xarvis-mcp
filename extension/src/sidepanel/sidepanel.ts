// SPDX-License-Identifier: Apache-2.0
// Human side panel: type a task, watch each local step, approve or reject destructive steps.
import type { AgentEvent } from '../shared/messages.ts';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const port = chrome.runtime.connect({ name: 'xarvis-panel' });
setInterval(() => port.postMessage({ type: 'ping' }), 20_000);

let currentApproval: string | null = null;
let running = false;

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
  meta.textContent = `${ev.tps.toFixed(1)} tok/s${ev.repaired ? ' repaired' : ''}`;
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
  } else if (ev.type === 'run-start') {
    $('steps').replaceChildren();
    $('result').hidden = true;
    $('perf').textContent = ev.source === 'bridge' ? 'agent task' : '';
    setRunning(true);
  } else if (ev.type === 'step') {
    $('steps').append(stepLi(ev));
    $('perf').textContent = `${ev.tps.toFixed(1)} tok/s, ${ev.tokens} tok, ttft ${Math.round(ev.ttftMs)} ms`;
  } else if (ev.type === 'run-end') {
    setRunning(false);
    const r = $('result'); r.hidden = false;
    r.textContent = `${ev.status}: ${ev.summary}`;
  } else if (ev.type === 'approval') {
    currentApproval = ev.approvalId;
    $('approval').hidden = false;
    $('apSource').textContent = ev.source === 'bridge' ? '(requested by a local agent)' : '';
    $('apWhat').textContent = `${ev.action.action} ${ev.action.target ?? ''} "${ev.label}"${ev.action.value ? ` value "${ev.action.value}"` : ''}`;
    $('apUrl').textContent = ev.url;
  } else if (ev.type === 'approval-closed') {
    if (ev.approvalId === currentApproval) { currentApproval = null; $('approval').hidden = true; }
  }
});

$('taskForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const task = $<HTMLTextAreaElement>('task').value.trim();
  if (task && !running) port.postMessage({ type: 'run', task });
});
$('stop').addEventListener('click', () => port.postMessage({ type: 'stop' }));
$('load').addEventListener('click', () => port.postMessage({ type: 'load' }));
$('approve').addEventListener('click', () => { if (currentApproval) port.postMessage({ type: 'decide', approvalId: currentApproval, approved: true }); });
$('reject').addEventListener('click', () => { if (currentApproval) port.postMessage({ type: 'decide', approvalId: currentApproval, approved: false }); });
