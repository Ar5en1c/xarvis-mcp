// SPDX-License-Identifier: Apache-2.0
// The agent loop against fake page and model dependencies: repair turn, the approval gate, stop conditions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runTask, type AgentDeps, type PageSnapshot } from '../extension/src/agent/loop.ts';
import type { Action } from '../extension/src/contract/contract.ts';

const page: PageSnapshot = {
  text: 'XARVIS/SNAPSHOT v1\n---\n[e1] input label="Email" val=""\n[e2] button label="Pay now" risk="destructive"',
  index: { e1: { kind: 'input', label: 'Email' }, e2: { kind: 'button', label: 'Pay now', risk: 'destructive' } },
};
const A = (o: Partial<Action>) => JSON.stringify({ thought: 'x', action: 'click', target: null, value: '', requires_approval: false, ...o });

function fake(replies: string[], approve: boolean | null) {
  const executed: { a: Action; approved: boolean }[] = [];
  const approvals: string[] = [];
  const prompts: string[] = [];
  const deps: AgentDeps = {
    snapshot: async () => page,
    generate: async (m) => { prompts.push(m.map((x) => x.content).join('\n')); return { text: replies.shift() ?? A({ action: 'done', value: 'end' }), tokens: 10, tps: 90, ttftMs: 200 }; },
    execute: async (a, approved) => { executed.push({ a, approved }); return { ok: true, detail: 'done' }; },
    requestApproval: async (a, card) => { approvals.push(`${a.action} ${card.label}`); if (approve === null) throw Error('approval must not be asked'); return approve; },
  };
  return { deps, executed, approvals, prompts };
}

test('happy path: fill then done; history reaches the next prompt', async () => {
  const f = fake([A({ action: 'fill', target: 'e1', value: 'a@b.co' }), A({ action: 'done', value: 'filled' })], null);
  const r = await runTask('fill email', f.deps);
  assert.equal(r.status, 'done');
  assert.equal(r.summary, 'filled');
  assert.equal(f.executed.length, 1);
  assert.match(f.prompts[1], /HISTORY:\n1\. fill e1 "a@b\.co" -> ok/);
});

test('a destructive click the model marks false still waits for the human; approval runs it with the flag', async () => {
  const f = fake([A({ target: 'e2', requires_approval: false })], true);
  const r = await runTask('pay', f.deps);
  assert.deepEqual(f.approvals, ['click Pay now']);
  assert.equal(f.executed[0].approved, true);
  assert.equal(r.steps[0].approvalForced, true);
  assert.equal(r.steps[0].outcome, 'ok (approved)');
});

test('rejection stops the run and nothing executes', async () => {
  const f = fake([A({ target: 'e2', requires_approval: true })], false);
  const r = await runTask('pay', f.deps);
  assert.equal(r.status, 'rejected');
  assert.equal(f.executed.length, 0);
});

test('one repair turn fixes an invalid reply; two invalid steps in a row end the run', async () => {
  const f = fake(['{"thought":"x","action":"click","target":"e9","value":"","requires_approval":false}', A({ action: 'fill', target: 'e1', value: 'z' })], null);
  const r = await runTask('t', f.deps, 3);
  assert.equal(r.steps[0].repaired, true);
  assert.equal(r.steps[0].outcome, 'ok');
  assert.match(f.prompts[1], /INVALID: target e9 is not on the current page\. Reply with one corrected JSON object\./);
  const g = fake(['nope', 'nope', 'nope', 'nope'], null);
  const r2 = await runTask('t', g.deps, 5);
  assert.equal(r2.status, 'invalid');
  assert.equal(g.executed.length, 0);
  assert.match(g.prompts[2], /1\. \? - "" -> invalid: no JSON object found/);
});

test('the same step three times stops as stuck', async () => {
  const s = A({ action: 'fill', target: 'e1', value: 'same' });
  const f = fake([s, s, s, s], null);
  const r = await runTask('t', f.deps);
  assert.equal(r.status, 'stuck');
  assert.equal(f.executed.length, 2);
});

test('ask_user ends the run with the question; max steps is honored', async () => {
  const f = fake([A({ action: 'ask_user', value: 'Which date?' })], null);
  assert.deepEqual([(await runTask('t', f.deps)).status, (await runTask('t', f.deps)).summary], ['ask_user', 'end']);
  const g = fake([A({ action: 'scroll', value: 'down' }), A({ action: 'scroll', value: 'up' }), A({ action: 'scroll', value: 'down' })], null);
  assert.equal((await runTask('t', g.deps, 2)).status, 'max_steps');
});

test('an executor-forced approval on a non-destructive snapshot target sets approvalForced', async () => {
  const f = fake([A({ action: 'select', target: 'e1', value: 'Delete all', requires_approval: false })], true);
  f.deps.snapshot = async () => ({
    text: 'XARVIS/SNAPSHOT v1\n---\n[e1] combobox label="Bulk actions" val=""',
    index: { e1: { kind: 'combobox', label: 'Bulk actions' } },
  });
  let calls = 0;
  f.deps.execute = async (a, approved) => {
    calls++;
    f.executed.push({ a, approved });
    if (!approved) return { ok: false, detail: 'destructive option', needsApproval: true, option: 'Delete all' };
    return { ok: true, detail: 'deleted' };
  };
  const r = await runTask('pick option', f.deps);
  assert.equal(calls, 2);
  assert.deepEqual(f.approvals, ['select Bulk actions']);
  assert.equal(r.steps[0].approvalForced, true);
  assert.equal(r.steps[0].approved, true);
  assert.equal(r.steps[0].outcome, 'ok (approved)');
});
