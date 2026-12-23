// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { CONTRACT, canonicalAction, type SnapshotIndex } from '../extension/src/contract/contract.ts';
import { verifyAction, firstJsonObject } from '../extension/src/contract/verify.ts';
import { classifyRisk, isDestructiveText, needsApproval } from '../extension/src/contract/risk.ts';
import { formatSnapshot, elementBody, clip, type SnapItem } from '../extension/src/contract/snapshot.ts';
import { buildMessages, historyText, repairMessages } from '../extension/src/contract/prompt.ts';

const index: SnapshotIndex = {
  e1: { kind: 'input', label: 'Work Email' },
  e2: { kind: 'select', label: 'Country', opts: ['Choose...', 'US', 'CA', 'UK'] },
  e3: { kind: 'checkbox', label: 'I agree' },
  e4: { kind: 'button', label: 'Submit Application', risk: 'destructive' },
  e5: { kind: 'table', label: 'Orders' },
  e6: { kind: 'button', label: 'Next' },
  e7: { kind: 'button', label: 'Disabled thing', disabled: true },
};
const J = (o: Record<string, unknown>) => JSON.stringify(o);
const base = { thought: 'Do it.', action: 'click', target: 'e6', value: '', requires_approval: false };

test('contract file is locked v1 and self consistent', () => {
  assert.equal(CONTRACT.contract, 'xarvis.dom_action.v1');
  assert.equal(CONTRACT.status, 'locked');
  assert.deepEqual(CONTRACT.action.key_order, CONTRACT.action.json_schema.required);
  for (const a of CONTRACT.action.json_schema.properties.action.enum) assert.ok(a in CONTRACT.action.actions, a);
  for (const k of CONTRACT.snapshot.attribute_order) assert.ok(k in CONTRACT.snapshot.attributes, k);
});

test('every contract example output verifies against its snapshot', () => {
  const ex = CONTRACT.examples;
  const idx: SnapshotIndex = { e1: { kind: 'input', label: 'Work Email' }, e2: { kind: 'select', label: 'Country', opts: ['Choose...', 'US', 'CA', 'UK'] }, e3: { kind: 'checkbox', label: 'I agree to the Terms' }, e4: { kind: 'button', label: 'Submit Application', risk: 'destructive' } };
  for (const e of ex) {
    const r = verifyAction(e.output, idx);
    assert.ok(r.ok, `${e.output}: ${r.errors.join('; ')}`);
    assert.equal(canonicalAction(r.action!), e.output, 'examples are in canonical form');
    assert.equal(r.approval_forced, false);
  }
});

test('verifier accepts a fenced, spaced object and takes the first object', () => {
  const r = verifyAction('```json\n{ "thought": "Fill email.", "action": "fill", "target": "e1", "value": "a@b.co", "requires_approval": false }\n```{"x":1}', index);
  assert.ok(r.ok, r.errors.join());
  assert.equal(r.action!.value, 'a@b.co');
  assert.equal(firstJsonObject('noise {"a":"}{"} tail'), '{"a":"}{"}');
});

test('verifier rejects malformed and out of contract actions', () => {
  const bad: [string, RegExp][] = [
    ['no json here', /no JSON object/],
    ['{"thought": "x", "action": "click"', /no JSON object/],
    [J({ ...base, extra: 1 }), /unknown key "extra"/],
    [J({ thought: 'x', action: 'click', target: 'e6', value: '' }), /missing key "requires_approval"/],
    [J({ ...base, action: 'hover' }), /unknown action/],
    [J({ ...base, target: 'e99' }), /not on the current page/],
    [J({ ...base, target: 'x1' }), /not an element id/],
    [J({ ...base, target: null }), /needs a target/],
    [J({ ...base, action: 'done', target: 'e1' }), /takes target null/],
    [J({ ...base, action: 'fill', target: 'e3', value: 'x' }), /cannot target a checkbox/],
    [J({ ...base, action: 'click', target: 'e5' }), /cannot target a table/],
    [J({ ...base, action: 'select', target: 'e2', value: 'Mexico' }), /not an option/],
    [J({ ...base, action: 'check', target: 'e3', value: 'yes' }), /"true" or "false"/],
    [J({ ...base, action: 'scroll', target: null, value: 'left' }), /"down" or "up"/],
    [J({ ...base, action: 'fill', target: 'e1', value: 'a\nb' }), /newline/],
    [J({ ...base, target: 'e7' }), /disabled/],
    [J({ ...base, requires_approval: 'no' }), /true or false/],
    [J({ ...base, thought: Array(22).fill('w').join(' ') }), /22 words/],
  ];
  for (const [text, re] of bad) {
    const r = verifyAction(text, index);
    assert.equal(r.ok, false, text);
    assert.match(r.errors.join('; '), re, text);
  }
});

test('click and targeted scroll take a null or missing value as empty; other actions still need one', () => {
  const { value: _drop, ...noValue } = base;
  for (const o of [{ ...base, value: null }, { ...base, value: undefined }, noValue, { ...noValue, action: 'scroll' }, { ...base, action: 'scroll', value: null }]) {
    const r = verifyAction(J(o), index);
    assert.ok(r.ok, `${J(o)}: ${r.errors.join('; ')}`);
    assert.equal(r.action!.value, '');
  }
  // The approval rule still applies.
  const d = verifyAction(J({ ...base, target: 'e4', value: null }), index);
  assert.ok(d.ok && d.action!.requires_approval && d.approval_forced);
  // Where the value decides what happens, nothing is guessed.
  for (const o of [{ ...base, action: 'fill', target: 'e1' }, { ...base, action: 'select', target: 'e2' }, { ...base, action: 'check', target: 'e3' }, { ...base, action: 'scroll', target: null }]) {
    assert.match(verifyAction(J({ ...o, value: null }), index).errors.join(), /value must be a string/);
    assert.match(verifyAction(J({ ...o, value: undefined }), index).errors.join(), /missing key "value"/);
  }
  assert.equal(verifyAction(J({ ...base, value: 5 }), index).ok, false);
  // check: a JSON true or false is clear.
  for (const v of [true, false]) assert.equal(verifyAction(J({ ...base, action: 'check', target: 'e3', value: v }), index).action?.value, String(v));
  assert.equal(verifyAction(J({ ...base, action: 'fill', target: 'e1', value: true }), index).ok, false);
});

test('select matches options case insensitively and trimmed', () => {
  assert.ok(verifyAction(J({ ...base, action: 'select', target: 'e2', value: ' ca ' }), index).ok);
});

test('safety: code forces approval on a destructive click, the model cannot lower it', () => {
  const r = verifyAction(J({ ...base, target: 'e4', requires_approval: false }), index);
  assert.ok(r.ok);
  assert.equal(r.action!.requires_approval, true);
  assert.equal(r.approval_forced, true);
  const r2 = verifyAction(J({ ...base, target: 'e6', requires_approval: true }), index);
  assert.equal(r2.action!.requires_approval, true, 'the model may raise the gate');
  assert.equal(r2.approval_forced, false);
});

test('risk classifier covers every pattern named in the spec and spares neutral labels', () => {
  for (const s of ['Submit', 'Pay $499', 'Purchase', 'Checkout', 'Check out', 'Delete account', 'Remove item', 'Send message', 'Post reply', 'Confirm order', 'Place order', 'Buy now', 'SUBMIT APPLICATION'])
    assert.equal(classifyRisk('button', [s]), 'destructive', s);
  for (const s of ['Next', 'Continue', 'Postal code', 'Payment method', 'Sender name', 'Removal policy', 'Apply filter', 'Add to cart', 'Search'])
    assert.equal(classifyRisk('button', [s]), undefined, s);
  assert.equal(classifyRisk('table', ['Delete log']), undefined, 'tables are not actionable');
  assert.equal(isDestructiveText([null, '', '  pay   now ']), true);
  // 1.0.3: account and access changes.
  for (const s of ['Revoke', 'Revoke access', 'Unsubscribe', 'Deactivate account', 'Cancel subscription', 'Cancel my subscription', 'cancel your subscription'])
    assert.equal(classifyRisk('button', [s]), 'destructive', s);
  for (const s of ['Cancel', 'Subscribe', 'Activate', 'Subscription settings', 'Revoked keys (3)', 'Cancel order notes'])
    assert.equal(classifyRisk('button', [s]), undefined, s);
  assert.equal(needsApproval('click', 'destructive'), true);
  assert.equal(needsApproval('fill', 'destructive'), false);
});

test('snapshot lines follow the contract grammar and attribute order', () => {
  assert.equal(elementBody({ kind: 'input', type: 'email', label: 'Work Email', val: '', req: true, inViewport: true, ref: 0 }), 'input[type=email] label="Work Email" val="" req');
  assert.equal(elementBody({ kind: 'select', label: 'Country', val: 'US', opts: ['US', 'CA', 'UK'], inViewport: true, ref: 0 }), 'select label="Country" val="US" opts=["US","CA","UK"]');
  assert.equal(elementBody({ kind: 'button', label: 'Submit Application', risk: 'destructive', inViewport: true, ref: 0 }), 'button label="Submit Application" risk="destructive"');
  assert.equal(elementBody({ kind: 'input', type: 'password', label: 'Password', val: 'hunter2', inViewport: true, ref: 0 }), 'input[type=password] label="Password" val="***"');
  assert.equal(elementBody({ kind: 'input', type: 'text', label: 'Say "hi" \\ there', val: '', inViewport: true, ref: 0 }), 'input label="Say \\"hi\\" \\\\ there" val=""');
  const many = Array.from({ length: 11 }, (_, i) => `Opt${i}`);
  assert.match(elementBody({ kind: 'select', label: 'X', val: 'Opt0', opts: many, inViewport: true, ref: 0 }), /opts=\["Opt0",.*"Opt7"\] more=3$/);
  assert.equal(clip('a'.repeat(70), 60).length, 60);
  assert.ok(clip('a'.repeat(70), 60).endsWith('...'));
});

test('snapshot respects the budget, keeps alerts and viewport first, numbers kept elements 1..N', () => {
  const items: SnapItem[] = [{ t: 'ctx', prefix: '#', text: 'Title', inViewport: true }];
  for (let i = 0; i < 200; i++) items.push({ t: 'el', el: { kind: 'input', label: `Field number ${i}`, val: '', inViewport: i >= 180, ref: i } });
  items.push({ t: 'ctx', prefix: '!', text: 'Email is required', inViewport: false });
  const r = formatSnapshot({ url: 'http://127.0.0.1/x', title: 'T', scrollY: 0, scrollHeight: 9000 }, items);
  assert.ok(r.chars <= CONTRACT.snapshot.max_chars, `chars ${r.chars}`);
  assert.ok(r.text.startsWith('XARVIS/SNAPSHOT v1\nurl: '));
  assert.match(r.text, /! Email is required/);
  assert.match(r.text, /\.\.\. \d+ more elements \(scroll to see\)$/);
  const kept = new Set(Object.values(r.refs));
  for (let i = 180; i < 200; i++) assert.ok(kept.has(i), `viewport element ${i} kept`);
  assert.ok(r.omitted > 0);
  const ids = [...r.text.matchAll(/^\[(e\d+)\]/gm)].map((m) => m[1]);
  assert.deepEqual(ids, ids.map((_, i) => `e${i + 1}`));
  assert.equal(Object.keys(r.index).length, ids.length);
});

test('prompt matches the contract template; page text with $ patterns is inserted verbatim', () => {
  const snap = 'XARVIS/SNAPSHOT v1\n[e1] button label="Pay $& $1 {task}"';
  const m = buildMessages('Buy {snapshot}', 2, 12, [{ action: 'fill', target: 'e1', value: 'say "x"', outcome: 'ok' }], snap);
  assert.equal(m[0].content, CONTRACT.prompt.system);
  assert.equal(m[1].content, `TASK: Buy {snapshot}\nSTEP: 2/12\nHISTORY:\n1. fill e1 "say \\"x\\"" -> ok\nPAGE:\n${snap}`);
  assert.equal(historyText([]), '(none)');
  const many = Array.from({ length: 10 }, (_, i) => ({ action: 'click' as const, target: null, value: '', outcome: `ok${i}` }));
  const h = historyText(many).split('\n');
  assert.equal(h.length, 8);
  assert.match(h[0], /^3\. click - "" -> ok2$/);
  const rep = repairMessages(m, 'bad', 'target e9 is not on the current page');
  assert.equal(rep.length, 4);
  assert.equal(rep[3].content, 'INVALID: target e9 is not on the current page. Reply with one corrected JSON object.');
});

test('risk check tolerates non-string values (an <li> has a numeric .value)', () => {
  assert.equal(isDestructiveText([0 as unknown as string, 'Delete all drafts']), true);
  assert.equal(isDestructiveText([3 as unknown as string, 'Export CSV']), false);
});

test('click and targeted scroll values normalize to "", clipped options map to the full option (contract 1.0.2)', () => {
  const index: SnapshotIndex = { e1: { kind: 'button', label: 'Next' }, e2: { kind: 'select', label: 'Plan', opts: ['Basic', 'Enterprise with dedicated support'] } };
  const c = verifyAction('{"thought":"Next.","action":"click","target":"e1","value":"2026-12-24","requires_approval":false}', index);
  assert.equal(c.ok, true); assert.equal(c.action?.value, '');
  const sc = verifyAction('{"thought":"See it.","action":"scroll","target":"e1","value":"down","requires_approval":false}', index);
  assert.equal(sc.ok, true); assert.equal(sc.action?.value, '');
  const sel = verifyAction('{"thought":"Pick it.","action":"select","target":"e2","value":"Enterprise with dedic...","requires_approval":false}', index);
  assert.equal(sel.ok, true); assert.equal(sel.action?.value, 'Enterprise with dedicated support');
  assert.equal(verifyAction('{"thought":"Pick it.","action":"select","target":"e2","value":"Gold","requires_approval":false}', index).ok, false);
});

test('invisible characters are ignored and "place your order" matches', () => {
  assert.equal(isDestructiveText(['Del​ete account']), true);
  assert.equal(isDestructiveText(['Del­ete account']), true);
  assert.equal(isDestructiveText(['Place your order']), true);
  assert.equal(isDestructiveText(['Confirm your order']), true);
  assert.equal(isDestructiveText(['Your order history']), false);
});

test('a select value naming an option by its text maps to the label the snapshot shows', () => {
  const index: SnapshotIndex = { e1: { kind: 'select', label: 'Plan', opts: ['Basic', 'Team plan'], optText: ['basic', 'team'] } };
  const v = verifyAction('{"thought":"Pick it.","action":"select","target":"e1","value":"team","requires_approval":false}', index);
  assert.equal(v.ok, true); assert.equal(v.action?.value, 'Team plan');
});
