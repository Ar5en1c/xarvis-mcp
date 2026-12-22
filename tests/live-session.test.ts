// SPDX-License-Identifier: Apache-2.0
// The live session against word by word speech on a fake clock: what runs early, what waits, stop, changes, approvals.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveSession, SETTLE_MS, type LiveDeps, type LiveEvent } from '../extension/src/live/session.ts';
import { followTurn, type RunResult } from '../extension/src/agent/loop.ts';
import type { SnapshotIndex } from '../extension/src/contract/contract.ts';

const tick = async (n = 12) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
function rig(o: { index?: SnapshotIndex; holdRun?: boolean } = {}) {
  let t = 0; const timers: { at: number; fn: () => void; off: boolean }[] = [];
  const log: string[] = [], events: LiveEvent[] = []; let card = false; let release: ((r: Partial<RunResult>) => void) | null = null;
  const d: LiveDeps = {
    look: async () => ({ text: 'p', index: o.index ?? {} }),
    reflex: async (r) => { log.push(`@${t} ${r.kind}${'dir' in r ? ' ' + r.dir : 'url' in r ? ' ' + r.url : 'label' in r ? ' ' + r.label : 'query' in r ? ' ' + r.query : ''}`); return { ok: true, detail: 'ok' }; },
    prime: (task) => { log.push(`prime ${task}`); },
    run: async (task, ro, stopped) => {
      log.push(`@${t} RUN ${task}${ro.before?.length ? ` (after ${ro.before.length})` : ''}`);
      const base: RunResult = { status: 'done', summary: 'ok', steps: [], extracted: [], history: [{ action: 'click', target: 'e1', value: '', outcome: 'ok' }] };
      if (!o.holdRun) return base;
      const r = await new Promise<Partial<RunResult>>((res) => { release = res; });
      return stopped() ? { ...base, status: 'stopped' } : { ...base, ...r };
    },
    cancel: () => { log.push(`@${t} cancel`); release?.({}); release = null; },
    rejectApproval: () => { const was = card; card = false; if (was) log.push('reject'); return was; },
    approvalOpen: () => card, readAhead: async () => { log.push('read'); }, emit: (e) => events.push(e), now: () => t,
    later: (ms, fn) => { const x = { at: t + ms, fn, off: false }; timers.push(x); return () => { x.off = true; }; },
  };
  const s = new LiveSession(d);
  const wait = async (ms: number) => { const end = t + ms; for (;;) { const x = timers.filter((y) => !y.off && y.at <= end).sort((a, b) => a.at - b.at)[0]; if (!x) break; t = x.at; x.off = true; x.fn(); await tick(); } t = end; await tick(); };
  /** Speak: one interim per word, 200 ms apart, then the final result 650 ms after the last word (as measured in Chrome 159). */
  const speak = async (text: string, fin = true) => { const w = text.split(' '); for (let i = 1; i <= w.length; i++) { s.hear(w.slice(0, i).join(' '), false); await tick(); await wait(200); } if (fin) { await wait(450); s.hear(text, true); await tick(); } };
  const acts = () => log.filter((x) => x !== 'read' && !x.startsWith('prime')); // it rereads the page whenever it is idle, also mid sentence
  return { s, log, acts, events, wait, speak, now: () => t, openCard: () => { card = true; }, finish: async () => { release?.({}); release = null; await tick(); } };
}

test('the first command runs while the second is still being spoken', async () => {
  const r = rig({ index: { e1: { kind: 'link', label: 'Pricing' } } });
  await r.speak('scroll down and open the pricing page');
  assert.equal(r.acts()[0], '@600 scroll down'); // the word "open" arrived at 600 ms; the sentence ended at 1400
  assert.match(r.acts()[1], /^@1[5-7]00 click Pricing$/);
  assert.equal(r.log.filter((x) => x.includes('scroll')).length, 1);
});

test('a lone plain command runs before the final result', async () => {
  const r = rig();
  await r.speak('go back');
  assert.equal(r.acts()[0], `@${200 + SETTLE_MS} back`);
  assert.equal(r.log.filter((x) => x.includes('back')).length, 1);
});

test('a task waits for the whole sentence, and keeps the order after an early command', async () => {
  const r = rig();
  await r.speak('open hacker news and find the top story about chips and tell me the title');
  assert.match(r.acts()[0], /open https:\/\/news\.ycombinator\.com\/$/);
  assert.match(r.acts()[1], /RUN find the top story about chips and tell me the title$/);
});

test('a phrase that grows after a pause is acted on whole', async () => {
  const r = rig({ index: { e4: { kind: 'button', label: 'Add Viper 15 to cart' }, e5: { kind: 'button', label: 'Add Aero 13 to cart' } } });
  await r.speak('click add', false); await r.wait(400);
  await r.speak('click add viper 15');
  assert.deepEqual(r.acts().filter((x) => x.includes('click')).map((x) => x.replace(/^@\d+ /, '')), ['click Add Viper 15 to cart']);
});

test('stop in the middle of a run ends it, and nothing after it runs', async () => {
  const r = rig({ holdRun: true });
  await r.speak('fill the form with my details');
  assert.ok(r.log.some((x) => x.includes('RUN')));
  r.s.hear('stop', false); await tick();
  assert.ok(r.log.at(-1)!.includes('cancel') || r.log.includes('read'));
  r.s.hear('stop', true); await tick();
  assert.equal(r.log.filter((x) => x.includes('RUN')).length, 1);
  assert.ok(r.events.some((e) => e.type === 'live-act' && e.what === 'stop' && e.detail === 'stopped'));
});

test('a change during a run continues from the steps already done', async () => {
  const r = rig({ holdRun: true });
  await r.speak('filter laptops under 500 dollars');
  await r.speak('make that 600');
  assert.ok(r.log.some((x) => /RUN filter laptops under 500 dollars\. The user now says: make that 600 \(after 1\)$/.test(x)), r.log.join('\n'));
  await r.finish();
});

test('an open approval card: yes does nothing, stop is a no', async () => {
  const r = rig(); r.openCard();
  await r.speak('yes approve it'); await r.speak('scroll down');
  assert.deepEqual(r.acts().filter((x) => !x.includes('cancel')), []);
  await r.speak('no no no');
  assert.ok(r.log.includes('reject'));
});

test('negated and corrected speech never acts early', async () => {
  const r = rig({ index: { e1: { kind: 'link', label: 'Pricing' } } });
  await r.speak("don't click pricing");
  assert.deepEqual(r.log.filter((x) => x.includes('click Pricing')), []);
  const q = rig(); await q.speak('open reddit no wait open hacker news');
  assert.ok(q.log.some((x) => x.includes('news.ycombinator')));
});

test('an address the recognizer spells another way at the end is not opened twice', async () => {
  const r = rig();
  for (const x of ['go to github.com', 'go to github.com trending', 'go to github.com trending and', 'go to github.com trending and scroll', 'go to github.com trending and scroll to the bottom']) { r.s.hear(x, false); await r.wait(200); }
  r.s.hear('Go to github.com/Trending and scroll to the bottom', true); await r.wait(500);
  assert.deepEqual(r.acts().map((x) => x.replace(/^@\d+ /, '')), ['open https://github.com/trending', 'scroll bottom']);
});

test('a click on a name that was misheard at first is made again as what was said', async () => {
  const r = rig({ index: { e1: { kind: 'link', label: '(Top)' }, e2: { kind: 'link', label: 'Talk' } } });
  for (const x of ['open', 'open the', 'open the top', 'open the top page']) { r.s.hear(x, false); await r.wait(150); }
  await r.wait(600); r.s.hear('open the Talk page', true); await r.wait(300);
  assert.deepEqual(r.acts().map((x) => x.replace(/^@\d+ /, '')), ['click (Top)', 'click Talk']);
  const q = rig({ index: { e2: { kind: 'link', label: 'Talk' } } });
  await q.speak('open the talk page'); await q.wait(300);
  assert.equal(q.acts().length, 1);
});

test('a change takes over what was still waiting in the same sentence, once', async () => {
  const r = rig({ holdRun: true });
  await r.speak('set the maximum price to 500 dollars and apply the filters', true);
  await r.speak('actually make that 400', true);
  assert.ok(r.log.some((x) => /RUN set the maximum price to 500 dollars, then apply the filters\. The user now says: actually make that 400/.test(x)), r.log.join('\n'));
  await r.finish(); await r.wait(1000);
  assert.equal(r.log.filter((x) => /RUN apply the filters/.test(x)).length, 0, r.log.join('\n'));
});

test('follow-up turns: same page, changed values, moved elements', () => {
  const a = 'scroll: 0/900\n---\n[e1] input label="Name" val=""\n[e2] button label="Next"';
  assert.equal(followTurn(a, a, 'ok'), 'ok. Next step.');
  assert.equal(followTurn(a, a.replace('val=""', 'val="Jo"'), 'ok'), 'ok. Changed:\n[e1] input label="Name" val="Jo"\nNext step.');
  assert.equal(followTurn(a, a + '\n[e3] link label="Help"', 'ok'), undefined);
  assert.equal(followTurn(a, a.replace('"Next"', '"Submit"'), 'ok'), undefined);
});

test('a complete one step command goes to the model while the person is still talking; each command is its own task', async () => {
  const r = rig();
  await r.speak('set the max price to 500 then apply the filters then add the viper 15 to the cart');
  const runs = r.acts().filter((x) => x.includes('RUN'));
  assert.deepEqual(runs.map((x) => x.replace(/^@\d+ RUN /, '')), ['set the max price to 500', 'apply the filters', 'add the viper 15 to the cart']);
  assert.ok(Number(/^@(\d+)/.exec(runs[0])![1]) <= 1400, runs[0]); // "apply" came at 1400; the sentence ended at 3600
});

test('a destructive or conditional command is not started before the sentence ends', async () => {
  const r = rig();
  await r.speak('submit the booking and then open the receipt', false);
  assert.deepEqual(r.acts().filter((x) => x.includes('RUN')), []);
  const q = rig(); await q.speak('apply the filters if they are not on and then scroll down', false);
  assert.deepEqual(q.acts().filter((x) => x.includes('RUN')), []);
});

test('the likely task gets a head start, but nothing runs from it', async () => {
  const r = rig();
  await r.speak('show me only the overdue invoices', false); await r.wait(200);
  assert.ok(r.log.includes('prime show me only the overdue invoices'));
  assert.deepEqual(r.acts(), []);
});
