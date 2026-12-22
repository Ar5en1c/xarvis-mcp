// SPDX-License-Identifier: Apache-2.0
// One live voice session: words come in while the person is still talking, plain commands run at once, the rest goes to
// the local model, and any "stop" ends everything. Page, browser, model and clock are injected, so tests run it whole.
//
// Speech can start, change and stop work. It can never approve a destructive step: a video or another person in the
// room can say "yes" too, so that takes a click in the side panel.
import type { PageSnapshot, RunResult } from '../agent/loop.ts';
import type { HistoryStep } from '../contract/prompt.ts';
import { clauses, isStop, reflexOf, tidy, type Reflex } from './intent.ts';

export type LiveEvent =
  | { type: 'live-state'; state: 'listening' | 'acting' | 'thinking' | 'asking' | 'off' }
  | { type: 'live-heard'; text: string; final: boolean }
  | { type: 'live-act'; what: string; ok: boolean; detail: string; early: boolean; ms: number }
  | { type: 'live-say'; text: string };

export interface LiveDeps {
  look(): Promise<PageSnapshot>;
  reflex(r: Reflex): Promise<{ ok: boolean; detail: string }>;
  /** Run the agent loop. stopped() turns true when this run must not act again. */
  run(task: string, before: HistoryStep[], stopped: () => boolean): Promise<RunResult>;
  /** Drop whatever the model is generating. */
  cancel(): void;
  /** Close an open approval card as a no. False when none was open. */
  rejectApproval(): boolean;
  approvalOpen(): boolean;
  /** Read the current page into the model, so the next task starts from it. */
  readAhead(): Promise<void>;
  emit(e: LiveEvent): void;
  now(): number;
  later(ms: number, fn: () => void): () => void;
}

/** How long the last clause has to stay unchanged before it runs without waiting for the recognizer's final result. */
export const SETTLE_MS = 300;

interface Utterance { id: number; text: string; final: boolean; taken: number; dead: boolean; startedAt: number; /** What already ran, by clause number. */ ran: Map<number, Reflex> }
interface Item { u: Utterance; i: number; text: string; early: boolean; heardAt: number }

const describe = (r: Reflex): string => r.kind === 'scroll' ? `scroll ${r.dir}` : r.kind === 'open' ? `open ${r.name}` : r.kind === 'search' ? `search "${r.query}"` : r.kind === 'click' ? `click "${r.label}"` : r.kind.replace('_', ' ');

export class LiveSession {
  private queue: Item[] = [];
  private u: Utterance | null = null;
  private seq = 0;
  private epoch = 0; // raised by every stop: work started under an older epoch may not act
  private pumping = false;
  private running: { task: string; epoch: number } | null = null;
  private settle: (() => void) | null = null;
  private wake: (() => void) | null = null;
  private on = true;

  private readonly d: LiveDeps;
  constructor(d: LiveDeps) { this.d = d; }

  get busy(): boolean { return this.pumping; }

  /** One recognizer result. Interim results replace each other; a final one closes the utterance. */
  hear(raw: string, final: boolean): void {
    const text = raw.replace(/\s+/g, ' ').trim();
    if (!this.on || (!text && !final)) return;
    const u = (this.u ??= { id: ++this.seq, text: '', final: false, taken: 0, dead: false, startedAt: this.d.now(), ran: new Map() });
    this.settle?.(); this.settle = null;
    const before = u.text;
    u.text = text; u.final = final;
    if (final) this.u = null;
    this.d.emit({ type: 'live-heard', text, final });
    if (u.dead) return;
    if (isStop(text)) { u.dead = true; this.stop(); return; }
    // A card is open: only a stop counts. Anything else would act on a page the person is being asked about.
    if (this.d.approvalOpen()) { if (final) this.d.emit({ type: 'live-say', text: 'Approve or reject this one in the panel first.' }); return; }
    // Something is already being worked on: a finished sentence changes the task, a half one does nothing yet.
    if (this.running) { if (final && tidy(text)) this.change(text); return; }
    const cs = clauses(text), prev = clauses(before);
    // Words added to a clause that is still waiting belong to it ("click add" ... "viper 15").
    for (const q of this.queue) if (q.u === u && cs[q.i] !== undefined) q.text = cs[q.i];
    // A clause that ran early and then grew into something else is done again as what it became.
    if (final) for (const [i, r] of [...u.ran]) if (cs[i] !== undefined && describe(reflexOf(cs[i], {}) ?? r) !== describe(r)) { u.ran.delete(i); this.queue.push({ u, i, text: cs[i], early: false, heardAt: this.d.now() }); }
    if (final) { this.take(u, cs, cs.length, false); this.wake?.(); return; }
    // A clause is done once another command has started after it, if the result before this one already had its words.
    let n = u.taken;
    while (n < cs.length - 1 && (prev[n] ?? '').startsWith(cs[n]) && this.plain(cs[n])) n++;
    this.take(u, cs, n, true);
    const last = cs.length - 1;
    if (u.taken === last && this.plain(cs[last])) this.settle = this.d.later(SETTLE_MS, () => { this.settle = null; if (!u.dead && !u.final && u.text === text) this.take(u, cs, cs.length, true); });
  }

  /** Whether a clause has the shape of a reflex. Names are matched later, against the page as it is then. */
  private plain(c: string): boolean {
    if (reflexOf(c, {})) return !/^(?:search|google|look up)\b/i.test(tidy(c)); // a query may still be growing
    return /^(?:click|press|tap|hit|open|go to|show)(?: on)? \S+/i.test(tidy(c)) && !/\b(?:don't|not|unless|if|without)\b/i.test(c);
  }

  private take(u: Utterance, cs: string[], upTo: number, early: boolean): void {
    for (; u.taken < upTo; u.taken++) this.queue.push({ u, i: u.taken, text: cs[u.taken], early, heardAt: this.d.now() });
    if (this.queue.length) void this.pump();
  }

  /** Stop everything now: planned steps, queued words, an open card. */
  stop(): void {
    this.epoch++;
    this.queue = [];
    this.settle?.(); this.settle = null;
    this.d.cancel();
    const card = this.d.rejectApproval();
    const did = !!this.running || this.pumping || card;
    this.wake?.();
    this.d.emit({ type: 'live-act', what: 'stop', ok: true, detail: did ? 'stopped' : 'nothing was running', early: false, ms: 0 });
  }

  off(): void { this.stop(); this.on = false; this.d.emit({ type: 'live-state', state: 'off' }); }

  private pendingChange: string | null = null;
  /** A new sentence during a run: end the current plan and continue from the page as it is, with the change added. */
  private change(text: string): void {
    this.pendingChange = this.pendingChange ? `${this.pendingChange}. ${tidy(text)}` : tidy(text);
    this.epoch++;
    this.d.cancel();
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length && this.on) {
        const q = this.queue[0], epoch = this.epoch;
        this.d.emit({ type: 'live-state', state: 'acting' });
        const page = await this.d.look().catch(() => null);
        if (epoch !== this.epoch) continue;
        const r = reflexOf(q.text, page?.index ?? {});
        if (r) {
          this.queue.shift();
          if (!q.u.final) q.u.ran.set(q.i, r);
          const t = this.d.now();
          const x = await this.d.reflex(r).catch((e) => ({ ok: false, detail: (e as Error).message }));
          this.d.emit({ type: 'live-act', what: describe(r), ok: x.ok, detail: x.detail, early: !q.u.final || q.early, ms: Math.round(this.d.now() - Math.min(t, q.heardAt)) });
          continue;
        }
        // Not a reflex on this page: the model takes this clause and the rest of the sentence, once it is complete.
        if (!q.u.final) { await new Promise<void>((res) => { this.wake = res; }); this.wake = null; continue; }
        const rest = this.queue.filter((x) => x.u === q.u).map((x) => tidy(x.text)).filter(Boolean);
        this.queue = this.queue.filter((x) => x.u !== q.u);
        if (rest.length) await this.think(rest.join(', then '));
      }
    } finally {
      this.pumping = false;
      if (this.on) { this.d.emit({ type: 'live-state', state: 'listening' }); if (!this.queue.length) void this.d.readAhead().catch(() => {}); }
    }
  }

  private async think(first: string): Promise<void> {
    let task = first, before: HistoryStep[] = [];
    for (;;) {
      const epoch = this.epoch;
      this.running = { task, epoch };
      this.pendingChange = null;
      this.d.emit({ type: 'live-state', state: 'thinking' });
      const r = await this.d.run(task, before, () => epoch !== this.epoch);
      this.running = null;
      const change = this.pendingChange as string | null;
      if (!change || !this.on) {
        if (r.status === 'done') this.d.emit({ type: 'live-say', text: r.summary || 'Done.' });
        else if (r.status === 'ask_user') { this.d.emit({ type: 'live-state', state: 'asking' }); this.d.emit({ type: 'live-say', text: r.summary }); }
        else if (r.status !== 'stopped' && r.status !== 'rejected') this.d.emit({ type: 'live-say', text: `I got stuck: ${r.summary}` });
        return;
      }
      task = `${task}. CHANGE: ${change}`;
      before = r.history ?? before;
    }
  }
}
