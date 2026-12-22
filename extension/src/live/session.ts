// SPDX-License-Identifier: Apache-2.0
// One live voice session: words come in while the person is still talking, plain commands run at once, the rest goes to
// the local model, and any "stop" ends everything. Page, browser, model and clock are injected, so tests run it whole.
//
// Speech can start, change and stop work. It can never approve a destructive step: a video or another person in the
// room can say "yes" too, so that takes a click in the side panel.
import type { PageSnapshot, RunOptions, RunResult } from '../agent/loop.ts';
import { words } from '../contract/rank.ts';
import { isDestructiveText } from '../contract/risk.ts';
import { clauses, gatedElement, isStop, reflexOf, tidy, type Reflex } from './intent.ts';
import { isPick } from './pick.ts';
import { achieves, answerWasSaid, correction, isOneStep, pointsBack, type Did } from './spoken.ts';

export type LiveEvent =
  | { type: 'live-state'; state: 'listening' | 'acting' | 'thinking' | 'asking' | 'off' }
  | { type: 'live-heard'; text: string; final: boolean }
  | { type: 'live-act'; what: string; ok: boolean; detail: string; early: boolean; ms: number }
  | { type: 'live-say'; text: string }
  /** Names on the page now, so the recognizer can expect them. */
  | { type: 'live-words'; words: string[] };

export interface LiveDeps {
  /** The page now. command: list what matches these words even when the page is too big to list whole. */
  look(command?: string): Promise<PageSnapshot>;
  reflex(r: Reflex): Promise<{ ok: boolean; detail: string }>;
  /** Run the agent loop. stopped() turns true when this run must not act again. */
  run(task: string, o: RunOptions, stopped: () => boolean): Promise<RunResult>;
  /** Start planning a task before it is certain. Nothing runs from it until run() asks for the same task on the same page. */
  prime(task: string): void;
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
interface Item { u: Utterance; i: number; text: string; early: boolean; heardAt: number; /** Another command started after it, so it will not grow. */ closed: boolean }

const describe = (r: Reflex): string => r.kind === 'scroll' ? `scroll ${r.dir}` : r.kind === 'open' ? `open ${r.name}` : r.kind === 'search' ? `search "${r.query}"` : r.kind === 'click' ? `click "${r.label}"` : r.kind.replace('_', ' ');

export class LiveSession {
  private queue: Item[] = [];
  private u: Utterance | null = null;
  private seq = 0;
  private epoch = 0; // raised by every stop: work started under an older epoch may not act
  private pumping = false;
  private running: { task: string; epoch: number; u: Utterance } | null = null;
  private settle: (() => void) | null = null;
  private wake: (() => void) | null = null;
  private on = true;
  /** What was said lately: the only source for values that get typed. */
  private said = '';

  private readonly d: LiveDeps;
  constructor(d: LiveDeps) { this.d = d; }

  get busy(): boolean { return this.pumping; }

  /** One recognizer result. Interim results replace each other; a final one closes the utterance. */
  hear(raw: string, final: boolean): void {
    const text = raw.replace(/\s+/g, ' ').trim();
    if (!this.on || (!text && !final)) return;
    // The first words of a sentence: make sure the page the model has read is the page as it is now.
    if (!this.u && !final && !this.pumping) void this.d.readAhead().catch(() => {});
    const u = (this.u ??= { id: ++this.seq, text: '', final: false, taken: 0, dead: false, startedAt: this.d.now(), ran: new Map() });
    this.settle?.(); this.settle = null;
    const before = u.text;
    u.text = text; u.final = final;
    if (final) { this.u = null; this.said = `${this.said} ${text}`.slice(-1200); }
    this.d.emit({ type: 'live-heard', text, final });
    if (u.dead) return;
    if (isStop(text)) { u.dead = true; this.stop(); return; }
    // A card is open: only a stop counts. Anything else would act on a page the person is being asked about.
    if (this.d.approvalOpen()) { if (final) this.d.emit({ type: 'live-say', text: 'Approve or reject this one in the panel first.' }); return; }
    // Another sentence is already being worked on: a finished one changes the task, a half one does nothing yet. The rest
    // of the same sentence is no change: its next commands are queued below.
    if (this.running && this.running.u !== u) { if (final && tidy(text)) this.change(text); return; }
    const cs = clauses(text), prev = clauses(before);
    // Words added to a clause that is still waiting belong to it ("click add" ... "viper 15").
    for (const q of this.queue) if (q.u === u && cs[q.i] !== undefined) { q.text = cs[q.i]; q.closed = final || q.i < cs.length - 1; }
    // A clause that ran early and then grew into something else is done again as what it became.
    if (final) for (const [i, r] of [...u.ran]) if (cs[i] !== undefined && this.grew(cs[i], r)) { u.ran.delete(i); this.queue.push({ u, i, text: cs[i], early: false, heardAt: this.d.now(), closed: true }); }
    if (final) { this.take(u, cs, cs.length, false); this.wake?.(); return; }
    // A clause is done once another command has started after it, if the result before this one already had its words.
    let n = u.taken;
    while (n < cs.length - 1 && (prev[n] ?? '').startsWith(cs[n]) && (this.plain(cs[n]) || this.early(cs[n]))) n++;
    this.take(u, cs, n, true);
    const last = cs.length - 1;
    if (u.taken >= last) this.settle = this.d.later(SETTLE_MS, () => {
      this.settle = null;
      if (u.dead || u.final || u.text !== text) return;
      // An address can still grow ("github.com" ... "slash trending"), so it waits; anything for the model gets a head start.
      if (u.taken > last) { if (this.wake && this.queue[0]?.u === u && this.queue[0].i === last) this.d.prime(tidy(cs[last])); return; }
      if (this.plain(cs[last]) && !/^(?:open|go to|visit)\b.*\S\.\S|\bdot\b/i.test(tidy(cs[last]))) this.take(u, cs, cs.length, true);
      else if (!this.pumping && !reflexOf(cs[last], {})) this.d.prime(tidy(cs[last]));
    });
  }

  /** A clause that ran early became another command by the end of the sentence. */
  private grew(now: string, ran: Reflex): boolean {
    const r = reflexOf(now, {});
    // A click was matched to one element by name. It is done again only when the final words no longer hold that name ("top" became "talk").
    if (ran.kind === 'click') { const said = new Set(words(now)); return !words(ran.label).some((w) => said.has(w)); }
    const same = (x: Reflex): string => (x.kind === 'open' ? x.url : describe(x)).toLowerCase();
    return r === null || same(r) !== same(ran);
  }

  /** A finished one step command the model may do while the person goes on talking. Nothing that could need approval. */
  private early(c: string): boolean {
    return isOneStep(c) && !pointsBack(c) && !isDestructiveText([c]) && !/\b(?:don't|dont|not|never|unless|if|without|except|instead|when|until)\b/i.test(c);
  }

  /** Whether a clause has the shape of a reflex. Names are matched later, against the page as it is then. */
  private plain(c: string): boolean {
    if (reflexOf(c, {})) return !/^(?:search|google|look up)\b/i.test(tidy(c)); // a query may still be growing
    return /^(?:click|press|tap|hit|open|go to|show)(?: on)? \S+/i.test(tidy(c)) && !/\b(?:don't|not|unless|if|without)\b/i.test(c);
  }

  private take(u: Utterance, cs: string[], upTo: number, early: boolean): void {
    for (; u.taken < upTo; u.taken++) this.queue.push({ u, i: u.taken, text: cs[u.taken], early, closed: u.final || u.taken < cs.length - 1, heardAt: this.d.now() });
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
        const page = await this.d.look(tidy(q.text)).catch(() => null);
        if (epoch !== this.epoch) continue;
        const r = reflexOf(q.text, page?.index ?? {});
        if (r) {
          this.read = null; // the page moves without the model seeing it
          this.queue.shift();
          if (!q.u.final) q.u.ran.set(q.i, r);
          const t = this.d.now();
          const x = await this.d.reflex(r).catch((e) => ({ ok: false, detail: (e as Error).message }));
          this.d.emit({ type: 'live-act', what: describe(r), ok: x.ok, detail: x.detail, early: !q.u.final || q.early, ms: Math.round(this.d.now() - Math.min(t, q.heardAt)) });
          continue;
        }
        // The model's turn. A one step command that is complete goes now; anything else waits for the end of the sentence.
        if (!q.u.final && !(q.closed && this.early(q.text))) { if (!q.closed) this.d.prime(tidy(q.text)); await new Promise<void>((res) => { this.wake = res; }); this.wake = null; continue; }
        const again = q.u.final || q.closed ? correction(q.text, this.did) : null;
        if (again) { this.queue.splice(0, 1, ...again.map((text) => ({ ...q, text, closed: true }))); continue; }
        const mine = [this.queue.shift()!];
        // "open it" means something only together with the words before it.
        while (this.queue[0]?.u === q.u && q.u.final && pointsBack(this.queue[0].text) && !isOneStep(q.text)) mine.push(this.queue.shift()!);
        const text = mine.map((x) => tidy(x.text)).filter(Boolean).join(', then ');
        if (!text) continue;
        const task = pointsBack(q.text) && !isPick(text) && this.last.length ? `${text} (just before: ${this.last.join(', then ')})` : text;
        this.last = [...this.last, text].slice(-2);
        if (!await this.think(task, text, q.u)) this.queue = this.queue.filter((x) => x.u !== q.u);
      }
    } finally {
      this.pumping = false;
      if (this.on) { this.d.emit({ type: 'live-state', state: 'listening' }); if (!this.queue.length) void this.d.readAhead().catch(() => {}); }
    }
  }

  /** The last two commands, for one that points back at them. */
  private last: string[] = [];
  /** The last steps that worked, for "make that 600". */
  private did: Did[] = [];
  private read: RunResult['read'] = null;

  /** Run one command through the agent loop. False when the rest of the sentence should not go on after it. */
  private async think(first: string, clause: string, u: Utterance): Promise<boolean> {
    let task = first, whole = first, before: RunResult['history'] = [], heard = '';
    for (;;) {
      const epoch = this.epoch;
      this.running = { task, epoch, u };
      this.pendingChange = null;
      this.d.emit({ type: 'live-state', state: 'thinking' });
      const spoken = (): string => `${this.said} ${u.text} ${heard}`;
      const pick = task === first && first === clause && isPick(clause), one = task === first && (pick || isOneStep(clause));
      const r: RunResult = await this.d.run(task, {
        before, read: this.read,
        first: task === first ? (index) => { const e = gatedElement(clause, index); return e ? { thought: 'Asked for by name.', action: 'click', target: e.id, value: '', requires_approval: true } : null; } : undefined,
        pick,
        finished: one ? (a, label) => achieves(clause, a, label) : undefined,
        refuse: (a, label, entry) => (!answerWasSaid(a, label, entry, spoken()) ? 'the user did not say this. Leave it empty and do the rest of the TASK, or reply done' : null),
      }, () => epoch !== this.epoch).catch((e): RunResult => ({ status: epoch !== this.epoch ? 'stopped' : 'error', summary: (e as Error).message, steps: [], extracted: [] }));
      this.running = null;
      this.did = [...this.did, ...r.steps.filter((s) => s.action && s.outcome.startsWith('ok')).map((s) => ({ action: s.action!.action, label: s.label, value: s.action!.value }))].slice(-8);
      this.read = r.read ?? null;
      const change = this.pendingChange as string | null;
      if (change && this.on) {
        heard = `${heard} ${change}`;
        // What was still waiting from the same sentence is part of the plan being changed, so it is planned once, here.
        const rest = this.queue.filter((x) => x.u === u).map((x) => tidy(x.text)).filter(Boolean);
        this.queue = this.queue.filter((x) => x.u !== u);
        whole = [whole, ...rest].join(', then ');
        task = `${whole}. The user now says: ${change}`;
        before = r.history ?? before;
        continue;
      }
      if (r.status === 'done' && r.summary && !this.queue.length) this.d.emit({ type: 'live-say', text: r.summary });
      else if (r.status === 'ask_user') { this.d.emit({ type: 'live-state', state: 'asking' }); this.d.emit({ type: 'live-say', text: r.summary }); }
      else if (r.status !== 'done' && r.status !== 'stopped' && r.status !== 'rejected') this.d.emit({ type: 'live-say', text: `I got stuck: ${r.summary}` });
      return r.status === 'done';
    }
  }
}
