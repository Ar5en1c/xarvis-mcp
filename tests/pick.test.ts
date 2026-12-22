// SPDX-License-Identifier: Apache-2.0
// The d1 picker: which commands it gets, its question, what a pick turns into, and that a pick passes the same gate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { closedString, isPick, optionQuestion, pickedAction, pickQuestion, valueStart } from '../extension/src/live/pick.ts';
import { answersNumbers } from '../extension/src/live/spoken.ts';
import { runTask, type AgentDeps, type PageSnapshot, type Picked } from '../extension/src/agent/loop.ts';
import type { Action, SnapshotIndex } from '../extension/src/contract/contract.ts';

const index: SnapshotIndex = {
  e1: { kind: 'input', label: 'Max price' }, e2: { kind: 'select', label: 'Status', opts: ['Choose...', 'Open', 'Closed'] },
  e3: { kind: 'checkbox', label: 'Email me offers' }, e4: { kind: 'button', label: 'Filters' }, e5: { kind: 'button', label: 'Revoke' },
  e6: { kind: 'button', label: 'Pay now', risk: 'destructive' }, e7: { kind: 'input', label: 'Resume' }, e8: { kind: 'button', label: 'Next', disabled: true }, e9: { kind: 'table', label: 'Orders' },
};
const page: PageSnapshot = { index, text: ['XARVIS/SNAPSHOT v1', 'url: x', 'title: Shop', '---', '[e1] input label="Max price" val=""', '[e2] select label="Status"', '[e3] checkbox label="Email me offers" state=checked',
  '[e4] button label="Filters" state=collapsed', '[e5] button label="Revoke"', '[e6] button label="Pay now" risk="destructive"', '[e7] input[type=file] label="Resume"', '[e8] button label="Next" disabled', '[e9] table label="Orders" rows=2 cols=2'].join('\n'), more: '[e5] button label="Revoke" group="iPad, last seen Monday"' };

test('d1 gets commands that are one control, in any wording', () => {
  for (const c of ['Dismiss the popup', 'Set the max price to 500', 'Order the list by last seen', 'I want bigger text', 'please mute this video', 'Check what files I sent', 'Hide the rows that are empty']) assert.equal(isPick(c), true, c);
  for (const c of ['What is the total', "Don't send it", 'Open it', 'Yes', 'thanks a lot', 'Write a reply to Ann', 'My first name is Sam and my last name is Lee', 'Set the city to Rome the date to May 4', 'Read me the first story', 'Open that', 'Remove that filter', 'Where are my files', 'Click next when it is done', 'stop']) assert.equal(isPick(c), false, c);
});

test('the question names each control once, with its row from the matches, and leaves tables out', () => {
  const q = pickQuestion('revoke the iPad', page)!;
  assert.equal(q.state.page, 'Shop');
  assert.deepEqual(q.options.map((o) => o.key), ['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8']);
  assert.equal(q.options[4].description, 'button "Revoke", next to: iPad, last seen Monday');
  assert.equal(q.options[1].description, 'menu "Status", options: Choose..., Open, Closed');
  assert.equal(pickQuestion('x y', { text: '', index: { e1: index.e1 } }), null);
  assert.deepEqual(optionQuestion('only closed ones', index.e2)!.options.map((o) => o.key), ['Open', 'Closed']);
});

test('a pick becomes the action its kind takes', () => {
  const a = (c: string, id: string) => pickedAction(c, id, page);
  assert.deepEqual(a('revoke the iPad', 'e5'), { action: 'click', value: '', ends: true });
  assert.equal(a('only show cheap ones', 'e4')!.ends, false); // it opens something, so the command isn't done
  assert.equal(a('search for shoes', 'e5')!.ends, false);
  assert.deepEqual(a('stop sending me offers', 'e3'), { action: 'check', value: 'false', ends: true });
  assert.equal(a('turn on offers', 'e3')!.value, 'true');
  assert.equal(a('I had enough of the offers', 'e3')!.value, 'false'); // no word for on or off: the other state
  assert.equal(a('cap it at 500', 'e1')!.value, null);
  assert.equal(a('upload my resume', 'e7'), null);
  assert.equal(a('go on', 'e8'), null);
  assert.equal(answersNumbers('three people on May 4', 'Travelers', '3'), false);
  assert.equal(answersNumbers('three people', 'Travelers', '3'), true);
});

test('the value is read up to its closing quote', () => {
  assert.equal(closedString('500"}'), '500');
  assert.equal(closedString('say \\"hi\\" now","req'), 'say "hi" now');
  assert.equal(closedString('50'), null);
  assert.ok(valueStart('e1').endsWith('"target":"e1","value":"'));
});

const P = (a: Partial<Action>, o: Partial<Picked> = {}): Picked => ({ action: { thought: 'Picked by d1, 95% sure.', action: 'click', target: 'e5', value: '', requires_approval: false, ...a }, p: 0.95, ms: 900, sure: true, ends: true, ...o });
function rig(picked: Picked | null, approve = false) {
  const ran: string[] = [], cards: string[] = []; let planned = 0;
  const deps: AgentDeps = {
    snapshot: async () => page, pick: async () => picked,
    generate: async () => { planned++; return { text: JSON.stringify({ thought: 'x', action: 'done', target: null, value: 'planned', requires_approval: false }), tokens: 1, tps: 1, ttftMs: 1 }; },
    execute: async (a) => { ran.push(`${a.action} ${a.target} ${a.value}`.trim()); return { ok: true, detail: 'ok' }; },
    requestApproval: async (_a, c) => { cards.push(c.label); return approve; },
  };
  return { deps, ran, cards, planned: () => planned };
}

test('a sure pick runs and ends the command without the planning model', async () => {
  const r = rig(P({})), x = await runTask('revoke the iPad', r.deps, 12, { pick: true, refuse: () => 'not said' });
  assert.equal(x.status, 'done'); assert.deepEqual(r.ran, ['click e5']); assert.equal(r.planned(), 0); assert.equal(x.steps[0].pick!.p, 0.95);
});
test('a destructive pick waits for the card, however sure', async () => {
  const r = rig(P({ target: 'e6' }, { p: 0.99 })), x = await runTask('settle the bill', r.deps, 12, { pick: true });
  assert.equal(x.status, 'rejected'); assert.deepEqual(r.cards, ['Pay now']); assert.deepEqual(r.ran, []);
});
test('typed text has to have been said, however sure', async () => {
  const r = rig(P({ action: 'fill', target: 'e1', value: '900' }, { ends: false })); await runTask('cap the price', r.deps, 12, { pick: true, refuse: () => 'not said' });
  assert.deepEqual(r.ran, []);
});
test('an unsure pick still answers to the refuse check, and no pick or an invalid one is planned as before', async () => {
  const a = rig(P({}, { sure: false, p: 0.6 })); await runTask('x', a.deps, 12, { pick: true, refuse: () => 'not said' }); assert.deepEqual(a.ran, []); assert.equal(a.planned(), 1);
  const b = rig(null); assert.equal((await runTask('x', b.deps, 12, { pick: true })).summary, 'planned');
  const c = rig(P({ target: 'e8' })); assert.equal((await runTask('x', c.deps, 12, { pick: true })).summary, 'planned'); assert.deepEqual(c.ran, []);
  const d = rig(P({})); assert.equal((await runTask('x', d.deps, 12)).summary, 'planned'); // not asked for: no pick
});
