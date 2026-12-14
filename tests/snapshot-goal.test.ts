// SPDX-License-Identifier: Apache-2.0
// Goal aware snapshot pieces that run without a browser: the Tier 1 ranker, the budget order with text blocks and
// scores, the time normalizer of fill, and the extract data line in HISTORY.
import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreForGoal, words } from '../extension/src/contract/rank.ts';
import { formatSnapshot, type SnapItem, type ElementDesc } from '../extension/src/contract/snapshot.ts';
import { toTime24 } from '../extension/src/content/values.ts';
import { dataText, runTask, type AgentDeps } from '../extension/src/agent/loop.ts';

const meta = { url: 'http://127.0.0.1/x', title: 'T', scrollY: 0, scrollHeight: 900 };
const el = (label: string, ref: number, extra: Partial<ElementDesc> = {}): SnapItem => ({ t: 'el', el: { kind: 'button', label, inViewport: true, ref, ...extra } });

test('words: lower case, stop words out, light suffix strip', () => {
  assert.deepEqual(words('Open the Settings for my Notifications'), ['open', 'setting', 'notification']);
});

test('scoreForGoal: the matching item scores highest, no shared word scores 0', () => {
  const s = scoreForGoal('Delete the draft in my invoices', [
    { name: 'Save', kind: 'button', inViewport: true },
    { name: 'Delete draft', kind: 'button', inViewport: true },
    { name: 'Invoices', ctx: 'Billing', kind: 'link', inViewport: true },
  ]);
  assert.equal(s[0], 0);
  assert.ok(s[1] > s[2] && s[2] > 0);
});

test('formatSnapshot: without a goal, text blocks are cut before elements', () => {
  const items: SnapItem[] = [];
  for (let i = 0; i < 40; i++) items.push({ t: 'ctx', prefix: '#', text: `paragraph ${i} `.repeat(8), inViewport: true, isText: true });
  items.push(el('Submit', 0));
  const r = formatSnapshot(meta, items, 1200, 300);
  assert.match(r.text, /\[e1\] button label="Submit"/);
  assert.ok(r.text.length <= 1200);
});

test('formatSnapshot: with scores, the best match is kept over items in view, output stays in page order', () => {
  const items: SnapItem[] = [];
  for (let i = 0; i < 60; i++) items.push(el(`Item ${i}`, i));
  items.push(el('Notifications', 60, { inViewport: false }));
  const scores = items.map((_, i) => (i === 60 ? 3 : 0));
  const plain = formatSnapshot(meta, items, 900, 225);
  const ranked = formatSnapshot(meta, items, 900, 225, scores);
  assert.doesNotMatch(plain.text, /Notifications/);
  assert.match(ranked.text, /label="Notifications"/);
  const ids = [...ranked.text.matchAll(/\[e(\d+)\]/g)].map((m) => Number(m[1]));
  assert.deepEqual(ids, ids.slice().sort((a, b) => a - b));
  assert.ok(ranked.omitted > 0);
});

test('formatSnapshot: text blocks render as # lines clipped to 200 characters', () => {
  const r = formatSnapshot(meta, [{ t: 'ctx', prefix: '#', text: 'x'.repeat(300), inViewport: true, isText: true }]);
  const line = r.text.split('\n').find((l) => l.startsWith('# x'))!;
  assert.equal(line.length, 2 + 200);
});

test('toTime24: 12 hour times become what a time input takes', () => {
  assert.equal(toTime24('9:37 PM'), '21:37');
  assert.equal(toTime24('12:34 pm'), '12:34');
  assert.equal(toTime24('12:05 AM'), '00:05');
  assert.equal(toTime24('8:04 a.m.'), '08:04');
  assert.equal(toTime24('7:15'), '07:15');
  assert.equal(toTime24('21:37'), '21:37');
  assert.equal(toTime24('soon'), 'soon');
});

test('dataText: table rows as one short line', () => {
  assert.equal(dataText({ headers: ['k', 'v'], rows: [{ k: 'Last name', v: 'Reynolds' }, { k: 'Gender', v: 'Male' }] }), 'Last name | Reynolds; Gender | Male');
  assert.ok(dataText({ rows: Array.from({ length: 50 }, (_, i) => ({ a: `row ${i}` })) }).length <= 300);
});

test('runTask: what extract read is in the next prompt', async () => {
  const replies = [
    '{"thought":"Read it.","action":"extract","target":"e1","value":"","requires_approval":false}',
    '{"thought":"Done.","action":"done","target":null,"value":"ok","requires_approval":false}',
  ];
  const prompts: string[] = [];
  const deps: AgentDeps = {
    snapshot: async () => ({ text: 'XARVIS/SNAPSHOT v1\n---\n[e1] table label="T" rows=1 cols=2', index: { e1: { kind: 'table', label: 'T' } } }),
    generate: async (m) => { prompts.push(m[1].content); return { text: replies.shift()!, tokens: 1, tps: 1, ttftMs: 1 }; },
    execute: async () => ({ ok: true, detail: 'extracted 1 rows', data: { headers: ['k', 'v'], rows: [{ k: 'Last name', v: 'Reynolds' }] } }),
    requestApproval: async () => false,
  };
  const r = await runTask('Find the last name.', deps, 3);
  assert.equal(r.status, 'done');
  assert.match(prompts[1], /1\. extract e1 "" -> ok: Last name \| Reynolds/);
});

test('scoreForGoal: a disabled match stays above items with no word in common', () => {
  const s = scoreForGoal('delete the draft', [
    { name: 'Delete draft', kind: 'button', disabled: true, inViewport: false },
    { name: 'Settings', kind: 'link', inViewport: true },
  ]);
  assert.ok(s[0] > 0 && s[1] === 0, JSON.stringify(s));
});

test('toTime24: an hour with one digit is padded, seconds kept', () => {
  assert.equal(toTime24('7:15:30'), '07:15:30');
  assert.equal(toTime24('7:15'), '07:15');
  assert.equal(toTime24('17:15'), '17:15');
});
