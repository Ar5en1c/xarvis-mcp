// SPDX-License-Identifier: Apache-2.0
// The agent loop, written against injected dependencies so it runs the same in the extension and in unit tests:
// snapshot -> prompt -> local model -> verifyAction (one repair turn) -> safety gate -> execute -> history.
import type { Action, SnapshotIndex } from '../contract/contract.ts';
import { buildMessages, repairMessages, type ChatMsg, type HistoryStep } from '../contract/prompt.ts';
import { verifyAction } from '../contract/verify.ts';
import { needsApproval } from '../contract/risk.ts';
import { clip } from '../contract/snapshot.ts';

export interface PageSnapshot { text: string; index: SnapshotIndex; /** Extra matches listed after the page text (domObserver more). */ more?: string }
export interface GenOut { text: string; tokens: number; tps: number; ttftMs: number; tau?: number | null }
export interface ExecOut { ok: boolean; detail: string; repaired?: boolean; data?: unknown; needsApproval?: boolean; option?: string }

/** An approval card: the target's label and row text, whether it is destructive, and the destructive node the executor would click on the way. */
/** Kinds whose snapshot entry records the text they show when it differs from the label (domObserver describe). */
export const SHOWN_KINDS = new Set<string>(['button', 'link', 'checkbox', 'radio']);
export interface ApprovalCard { label: string; destructive: boolean; option?: string; ctx?: string; /** The text the target showed when the card was made (its shown text, else its label); the executor refuses if it changed. */ shown?: string }

/**
 * What a fast runtime needs to answer without reading the whole prompt again. follow is set when the page is the one the
 * model already read, apart from the changed lines it lists: one short user turn then stands in for the full prompt.
 */
export interface Turn { task: string; step: number; page: string; more?: string; follow?: string }
/** The page the model last read and how the step on it went, handed from one spoken command to the next. */
export interface ReadState { page: string; outcome: string }
export interface RunOptions {
  before?: HistoryStep[];
  read?: ReadState | null;
  /** The first action, when code already knows it from the words. It is verified and gated like any other. */
  first?(index: SnapshotIndex): Action | null;
  /** Code's own check that this action, which ran, is all the task asked for. */
  finished?(a: Action, label: string): boolean;
  /** The task is one control to pick, so the picker gets the first step (AgentDeps.pick). */
  pick?: boolean;
  /** A reason not to run this action, told to the model as the step's outcome. */
  refuse?(a: Action, label: string, entry?: SnapshotIndex[string]): string | null;
}

/** A first step from the decision model. It is verified and gated like any other action. */
export interface Picked {
  action: Action; p: number; ms: number;
  /** Sure enough to count as said: the caller's refuse check is not asked, except about typed text. */
  sure: boolean;
  /** This step is all that was asked for. */
  ends: boolean;
}

export interface AgentDeps {
  snapshot(): Promise<PageSnapshot>;
  /** Null when it can't tell, and then generate takes the step. */
  pick?(task: string, page: PageSnapshot): Promise<Picked | null>;
  /** structured: the repair turn, where the runtime may force the contract's key spans. */
  generate(messages: ChatMsg[], o?: { structured?: boolean; turn?: Turn }): Promise<GenOut>;
  /**
   * card: what the human saw and approved. The executor refuses if the target's label, row or risk changed, and clicks
   * no destructive node other than the target and the one the card names.
   */
  execute(action: Action, approved: boolean, card?: ApprovalCard): Promise<ExecOut>;
  /** Resolves true only when a human approved this card in the side panel. */
  requestApproval(action: Action, card: ApprovalCard): Promise<boolean>;
  onStep?(s: StepRecord): void;
  shouldStop?(): boolean;
}

export interface StepRecord {
  step: number;
  raw: string;
  action: Action | null;
  label: string;
  outcome: string;
  detail: string;
  tokens: number;
  tps: number;
  ttftMs: number;
  tau: number | null;
  repaired: boolean;
  approvalForced: boolean;
  approved: boolean | null;
  data?: unknown;
  /** The decision model chose this step: how sure it was, and how long it took. */
  pick?: { p: number; ms: number };
  /** When the page action began (Date.now()), if there was one. */
  startedAt?: number;
}

export interface RunResult {
  status: 'done' | 'ask_user' | 'rejected' | 'max_steps' | 'stuck' | 'invalid' | 'stopped' | 'error';
  summary: string;
  steps: StepRecord[];
  extracted: unknown[];
  /** Every step so far in prompt form, for a run that continues this one after a spoken change. */
  history?: HistoryStep[];
  read?: ReadState | null;
}

/** Whether this action must wait for a human: the model's flag (it may only raise the gate) or code's own rule. */
export function gateNeeded(a: Action, index: SnapshotIndex): boolean {
  const e = a.target ? index[a.target] : undefined;
  return a.requires_approval || needsApproval(a.action, e?.risk);
}

/** Extracted data as one short line: table rows as cell texts joined by " | ", rows by "; ", cut to 300 characters. */
export function dataText(data: unknown): string {
  const rows = (data as { rows?: unknown })?.rows;
  const t = Array.isArray(rows) ? rows.map((r) => Object.values(r as Record<string, unknown>).map(String).join(' | ')).join('; ') : JSON.stringify(data) ?? '';
  return clip(t, 300);
}

/** The follow-up turn after a step, or undefined when the page gained, lost or renamed anything (ids may have moved). */
export function followTurn(before: string, after: string, outcome: string): string | undefined {
  const a = before.split('\n'), b = after.split('\n');
  const name = (l: string): string => /^\[e\d+\] \S+(?: label="(?:[^"\\]|\\.)*")?/.exec(l)?.[0] ?? l;
  if (a.length !== b.length || a.some((l, i) => name(l) !== name(b[i]))) return undefined;
  const changed = b.filter((l, i) => l !== a[i]);
  return changed.length ? `${outcome}. Changed:\n${changed.join('\n')}\nNext step.` : `${outcome}. Next step.`;
}

export async function runTask(task: string, deps: AgentDeps, maxSteps = 12, opts: RunOptions = {}): Promise<RunResult> {
  const history: HistoryStep[] = [...(opts.before ?? [])];
  let read: ReadState | null = opts.read ?? null;
  let refused = 0;
  const steps: StepRecord[] = [];
  const extracted: unknown[] = [];
  let lastKey = '', repeats = 0, invalidRun = 0;
  const end = (status: RunResult['status'], summary: string): RunResult => ({ status, summary, steps, extracted, history, read });
  for (let step = 1; step <= maxSteps; step++) {
    if (deps.shouldStop?.()) return end('stopped', 'stopped by the user');
    const snap = await deps.snapshot();
    const msgs = buildMessages(task, step, maxSteps, history, snap.more ? `${snap.text}\n${snap.more}` : snap.text);
    let follow = read ? followTurn(read.page, snap.text, read.outcome) : undefined;
    if (follow !== undefined && step === 1) follow = `${follow.slice(0, -'Next step.'.length)}${snap.more ? `Also on the page:\n${snap.more}\n` : ''}TASK: ${task}`;
    read = null;
    // A stop drops the model's reply midway, which arrives here as an error: end the run and keep its history.
    const ask = async (m: ChatMsg[], o?: { structured?: boolean; turn?: Turn }): Promise<GenOut | null> => {
      try { return await deps.generate(m, o); } catch (e) { if (deps.shouldStop?.()) return null; throw e; }
    };
    const known = step === 1 ? opts.first?.(snap.index) : null;
    let picked = step === 1 && !known && opts.pick && deps.pick ? await deps.pick(task, snap).catch(() => null) : null;
    if (deps.shouldStop?.()) return end('stopped', 'stopped by the user');
    if (picked && !verifyAction(JSON.stringify(picked.action), snap.index).ok) picked = null;
    const code = known ?? picked?.action;
    let gen: GenOut | null = code ? { text: JSON.stringify(code), tokens: 0, tps: 0, ttftMs: picked?.ms ?? 0 } : await ask(msgs, { turn: { task, step, page: snap.text, more: snap.more, follow } });
    if (!gen || deps.shouldStop?.()) return end('stopped', 'stopped by the user');
    let v = verifyAction(gen.text, snap.index);
    let repaired = false, tokens = gen.tokens;
    const tps = gen.tps, ttftMs = gen.ttftMs, tau = gen.tau ?? null;
    if (!v.ok) {
      gen = await ask(repairMessages(msgs, gen.text, v.errors[0]), { structured: true });
      if (!gen) return end('stopped', 'stopped by the user');
      tokens += gen.tokens;
      v = verifyAction(gen.text, snap.index);
      repaired = true;
    }
    const rec: StepRecord = { step, raw: gen.text, action: v.action, label: '', outcome: '', detail: '', tokens, tps, ttftMs, tau, repaired, approvalForced: v.approval_forced, approved: null };
    if (picked) rec.pick = { p: picked.p, ms: picked.ms };
    if (!v.ok || !v.action) {
      rec.outcome = `invalid: ${v.errors[0]}`;
      history.push({ action: '?', target: null, value: '', outcome: rec.outcome });
      steps.push(rec); deps.onStep?.(rec);
      if (++invalidRun >= 2) return end('invalid', `the model gave no valid action twice in a row (${v.errors[0]})`);
      continue;
    }
    invalidRun = 0;
    // Stop can arrive while the repair turn runs; nothing planned before it may still act.
    if (deps.shouldStop?.()) return end('stopped', 'stopped by the user');
    const a = v.action;
    rec.label = a.target ? snap.index[a.target]?.label ?? '' : '';
    if (a.action === 'done' || a.action === 'ask_user') {
      rec.outcome = 'ok'; rec.detail = a.value;
      steps.push(rec); deps.onStep?.(rec);
      return end(a.action, a.value);
    }
    const key = `${a.action}|${a.target}|${a.value}`;
    repeats = key === lastKey ? repeats + 1 : 0; lastKey = key;
    if (repeats >= 2) {
      rec.outcome = 'failed: same step three times'; steps.push(rec); deps.onStep?.(rec);
      return end('stuck', `stopped: ${a.action} ${a.target ?? ''} repeated three times`);
    }
    const no = picked?.sure && a.action !== 'fill' ? null : opts.refuse?.(a, rec.label, a.target ? snap.index[a.target] : undefined);
    if (no) {
      rec.outcome = `failed: ${no}`; rec.detail = no;
      history.push({ action: a.action, target: a.target, value: a.value, outcome: rec.outcome });
      steps.push(rec); deps.onStep?.(rec);
      if (++refused >= 3) return end('done', '');
      if (!repaired && !picked) read = { page: snap.text, outcome: rec.outcome };
      continue;
    }
    let approved = false;
    const reject = (): RunResult => {
      rec.outcome = 'rejected by user';
      history.push({ action: a.action, target: a.target, value: a.value, outcome: rec.outcome });
      steps.push(rec); deps.onStep?.(rec);
      return end('rejected', `the human rejected: ${a.action} "${rec.label}"`);
    };
    const entry = a.target ? snap.index[a.target] : undefined;
    // The card also names what the page shows when the label comes from elsewhere (an aria-label).
    let card: ApprovalCard = { label: rec.label, destructive: entry?.risk === 'destructive', ctx: entry?.ctx, option: entry?.shown, shown: entry && SHOWN_KINDS.has(entry.kind) ? entry.shown ?? entry.label : undefined };
    if (gateNeeded(a, snap.index)) {
      approved = await deps.requestApproval(a, card);
      rec.approved = approved;
      if (!approved) return reject();
      if (deps.shouldStop?.()) return end('stopped', 'stopped by the user');
    }
    rec.startedAt = Date.now();
    let r = await deps.execute(a, approved, approved ? card : undefined);
    // The executor found a destructive node on the way (a combobox option, a label), or the target turned destructive:
    // ask with that on the card, then run once more.
    if (!r.ok && r.needsApproval) {
      rec.approvalForced = true;
      card = { ...card, destructive: true, option: r.option ?? card.option };
      approved = await deps.requestApproval(a, card);
      rec.approved = approved;
      if (!approved) return reject();
      r = await deps.execute(a, true, card);
    }
    rec.detail = r.detail;
    rec.repaired = rec.repaired || !!r.repaired;
    rec.outcome = r.ok ? (approved ? 'ok (approved)' : 'ok') : `failed: ${r.detail}`;
    if (r.data !== undefined) { rec.data = r.data; extracted.push(r.data); }
    // What extract read goes back to the model in HISTORY (the page may not show it in the snapshot).
    const dt = r.ok && r.data !== undefined ? dataText(r.data) : '';
    const seen = dt ? `${rec.outcome}: ${dt}` : rec.outcome;
    history.push({ action: a.action, target: a.target, value: a.value, outcome: seen });
    if (!repaired && !code) read = { page: snap.text, outcome: seen };
    steps.push(rec); deps.onStep?.(rec);
    if (r.ok && (picked?.ends || opts.finished?.(a, rec.label))) return end('done', '');
  }
  return end('max_steps', `reached ${maxSteps} steps`);
}
