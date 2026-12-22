// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { answerWasSaid, correction, achieves, isOneStep, pointsBack, wasSaid } from '../extension/src/live/spoken.ts';
import type { Action } from '../extension/src/contract/contract.ts';
const A = (action: Action['action'], value = ''): Action => ({ thought: '', action, target: 'e1', value, requires_approval: false });

test('one step commands', () => {
  for (const s of ['apply the filters', 'set the max price to 500', 'add the Viper 15 gaming laptop to the cart', 'open the talk page', 'turn on outdoor seating', 'set my experience to six to nine years', 'show me only the overdue invoices']) assert.equal(isOneStep(s), true, s);
  for (const s of ['set the city to Lisbon the date to December 24 2026', 'fill in the form with my details', 'my first name is Sam', 'book a table for four at Casa Azul', 'add milk and eggs to the list']) assert.equal(isOneStep(s), false, s);
});
test('an action finishes the command it was asked for, and only that', () => {
  assert.ok(achieves('apply the filters', A('click'), 'Apply filters'));
  assert.ok(achieves('open the talk page', A('click'), 'Talk'));
  assert.ok(achieves('add the viper 15 gaming laptop to the card', A('click'), 'Add Viper 15 Gaming to cart'));
  assert.ok(achieves('set the max price to five hundred', A('fill', '500'), 'Max price ($)') === false); // "five hundred" arrives as 500 from the recognizer
  assert.ok(achieves('set the max price to 500', A('fill', '500'), 'Max price ($)'));
  assert.ok(achieves('show me only the overdue invoices', A('select', 'Overdue'), 'Status'));
  assert.ok(achieves('set my experience to 6 to 9 years', A('select', '6-9'), 'Years of experience'));
  assert.ok(achieves('turn on outdoor seating', A('check', 'true'), 'Outdoor seating'));
  assert.ok(!achieves('add the viper 15 to the cart', A('click'), 'Apply filters'));
  assert.ok(!achieves('open the talk page', A('scroll', 'down'), ''));
});
test('only what was said can be typed', () => {
  const h = 'My first name is Sam, last name Rivera, email sam at example dot com, phone 555 010 4477, six to nine years, December 24th 2026';
  for (const v of ['Sam', 'Rivera', 'Sam Rivera', 'sam@example.com', '555-010-4477', '6-9', '2026-12-24', '12/24/2026']) assert.equal(wasSaid(v, h), true, v);
  for (const v of ['sam.rivera@example.com', '555-555-0100', 'https://linkedin.com/in/samrivera', 'Samuel', '2026-12-25', 'I love building UIs']) assert.equal(wasSaid(v, h), false, v);
  assert.equal(wasSaid('$1,500', 'set it to 1500'), true);
});
test('words that point back', () => {
  assert.ok(pointsBack('open it')); assert.ok(pointsBack('click that one')); assert.ok(!pointsBack('reload this page')); assert.ok(!pointsBack('apply the filters'));
});

test('typing a query does not finish a search command', () => {
  const a = { thought: '', action: 'fill' as const, target: 'e1', value: 'Alan Turing', requires_approval: false };
  assert.equal(achieves('search Wikipedia for Alan Turing', a, 'Search Wikipedia'), false);
  assert.equal(achieves('search Wikipedia for Alan Turing', { ...a, action: 'click', value: '' }, 'Search'), true);
});

test('a field that covers only part of the sentence does not finish it', () => {
  const a = { thought: '', action: 'fill' as const, target: 'e1', value: 'Lisbon', requires_approval: false };
  assert.equal(achieves('Set the city to Lisbon the date December 24 2026', a, 'City'), false);
  assert.equal(achieves('Set the city to Lisbon', a, 'City'), true);
  assert.equal(achieves('set the max price to 500 dollars', { ...a, value: '500' }, 'Max price ($)'), true);
  assert.equal(achieves('show me only the overdue invoices', { ...a, action: 'select', value: 'Overdue' }, 'Status'), true);
});

test('nothing is ticked or chosen on a form that the person did not say', () => {
  const heard = 'My first name is Sam and my last name is Rivera fill that in and set my experience to 6 to 9 years';
  const act = (action: 'check' | 'select' | 'click', value: string) => ({ thought: '', action, target: 'e1', value, requires_approval: false });
  const work = { kind: 'radio' as const, label: 'Yes', ctx: 'Are you authorized to work in the US? Yes No' };
  assert.equal(answerWasSaid(act('check', 'true'), 'Yes', work, heard), false);
  assert.equal(answerWasSaid(act('click', ''), 'Yes', work, heard), false);
  assert.equal(answerWasSaid(act('check', 'true'), 'Yes', work, 'my work email is sam at example dot com'), false);
  assert.equal(answerWasSaid(act('check', 'true'), 'Yes', work, 'yes I am authorized to work in the US'), true);
  assert.equal(answerWasSaid(act('select', '3-5'), 'Years of experience', { kind: 'select', label: 'Years of experience' }, heard), false);
  assert.equal(answerWasSaid(act('select', '6-9'), 'Years of experience', { kind: 'select', label: 'Years of experience' }, heard), true);
  assert.equal(answerWasSaid(act('select', 'Price: low to high'), 'Sort by', { kind: 'select', label: 'Sort by' }, 'sort by the cheapest'), true);
  assert.equal(answerWasSaid(act('select', 'Overdue'), 'Status', { kind: 'select', label: 'Status' }, 'show me only the overdue invoices'), true);
  assert.equal(answerWasSaid(act('check', 'true'), 'Outdoor seating', { kind: 'checkbox', label: 'Outdoor seating' }, 'turn on outdoor seating'), true);
  assert.equal(answerWasSaid(act('click', ''), 'Apply filters', { kind: 'button', label: 'Apply filters' }, 'show the cheap ones'), true);
});

test('"make that 600" sets the last number again and applies it again', () => {
  const did = [{ action: 'fill', label: 'Max price ($)', value: '500' }, { action: 'click', label: 'Apply filters', value: '' }];
  assert.deepEqual(correction('make that 600', did), ['set the Max price to 600', 'click Apply filters']);
  assert.deepEqual(correction('actually change it to 600', did.slice(0, 1)), ['set the Max price to 600']);
  assert.equal(correction('make that Porto', did), null);
  assert.equal(correction('make that 600', []), null);
  assert.equal(correction('make me a sandwich', did), null);
});

test('a button that adds or sends something needs a word of its own to have been said', () => {
  const click = { thought: '', action: 'click' as const, target: 'e1', value: '', requires_approval: false }, b = (label: string) => ({ kind: 'button' as const, label });
  assert.equal(answerWasSaid(click, 'Add Aero 13 Ultrabook to cart', b('Add Aero 13 Ultrabook to cart'), 'set the max price to 500 and apply the filters'), false);
  assert.equal(answerWasSaid(click, 'Add Viper 15 Gaming to cart', b('Add Viper 15 Gaming to cart'), 'add the Viper 15 gaming laptop to the card'), true);
  assert.equal(answerWasSaid(click, 'Search', b('Search'), 'find Alan Turing'), true);
});
