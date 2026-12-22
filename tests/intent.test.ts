// SPDX-License-Identifier: Apache-2.0
// Spoken commands: what runs from code, what waits for the model, and what must never run as a reflex.
import test from 'node:test';
import assert from 'node:assert/strict';
import { afterCorrection, clauses, isStop, namedElement, gatedElement, reflexOf, spokenUrl, knownSite } from '../extension/src/live/intent.ts';
import type { SnapshotIndex } from '../extension/src/contract/contract.ts';

const page: SnapshotIndex = {
  e1: { kind: 'link', label: 'Pricing' }, e2: { kind: 'link', label: 'Docs' }, e3: { kind: 'button', label: 'Delete account', risk: 'destructive' },
  e4: { kind: 'button', label: 'Add Viper 15 Gaming to cart' }, e5: { kind: 'button', label: 'Add Aero 13 to cart' }, e6: { kind: 'button', label: 'Next', disabled: true },
  e7: { kind: 'button', label: 'Confirm', risk: 'destructive' }, e8: { kind: 'link', label: 'Sign in' }, e9: { kind: 'link', label: 'Sign in' },
};
const R = (s: string, i: SnapshotIndex = page) => reflexOf(s, i);

test('plain commands need no model', () => {
  assert.deepEqual(R('scroll down'), { kind: 'scroll', dir: 'down' });
  assert.deepEqual(R('Okay, scroll up a bit please.'), { kind: 'scroll', dir: 'up' });
  assert.deepEqual(R('scroll to the bottom'), { kind: 'scroll', dir: 'bottom' });
  assert.deepEqual(R('go back'), { kind: 'back' });
  assert.deepEqual(R('open a new tab'), { kind: 'new_tab' });
  assert.deepEqual(R('open hacker news'), { kind: 'open', url: 'https://news.ycombinator.com/', name: 'hacker news' });
  assert.deepEqual(R('go to example dot com'), { kind: 'open', url: 'https://example.com', name: 'example dot com' });
  assert.deepEqual(R('search for webgpu inference engines'), { kind: 'search', query: 'webgpu inference engines' });
  assert.deepEqual(R('open the pricing page'), { kind: 'click', target: 'e1', label: 'Pricing' });
  assert.deepEqual(R('click on docs'), { kind: 'click', target: 'e2', label: 'Docs' });
  assert.deepEqual(R('click add viper 15 gaming'), { kind: 'click', target: 'e4', label: 'Add Viper 15 Gaming to cart' });
});

test('a destructive element is never a reflex, whatever was said', () => {
  for (const s of ['click delete account', 'press confirm', 'open delete account', 'click the confirm button', 'hit submit', 'click pay now']) assert.equal(R(s), null, s);
  assert.equal(namedElement('confirm', page), null);
});

test('unclear, disabled or hedged commands go to the model', () => {
  for (const s of ['click add', 'click sign in', 'click next', "don't click pricing", 'open pricing unless it is empty', 'click pricing if there is a discount', 'what is on the pricing page', 'fill in my email', 'open my last invoice'])
    assert.equal(R(s), null, s);
});

test("a page's own search box is used by the model, not replaced by a web search", () => {
  const shop: SnapshotIndex = { e1: { kind: 'input', label: 'Search products' } };
  assert.equal(R('search for headphones', shop), null);
  assert.deepEqual(R('google noise cancelling headphones', shop), { kind: 'search', query: 'noise cancelling headphones' });
});

test('clauses split where a new command starts, not at every and', () => {
  assert.deepEqual(clauses('open hacker news and click the first story'), ['open hacker news', 'click the first story']);
  assert.deepEqual(clauses('scroll down then open the pricing page and then go back'), ['scroll down', 'open the pricing page', 'go back']);
  assert.deepEqual(clauses('search for salt and pepper'), ['search for salt and pepper']);
  assert.deepEqual(clauses('set the max price to 500 apply the filters and add the viper to the cart'), ['set the max price to 500', 'apply the filters', 'add the viper to the cart']);
  assert.deepEqual(clauses('search for how to open the door'), ['search for how to open the door']);
  assert.deepEqual(clauses('turn on outdoor seating'), ['turn on outdoor seating']);
  assert.deepEqual(clauses('set the max price to 500 and apply the filters make that 600'), ['set the max price to 500', 'apply the filters', 'make that 600']);
});

test('stop is heard on its own, and not inside other words', () => {
  for (const s of ['stop', 'Stop.', 'wait', 'no no no', 'cancel that', 'never mind', 'hold on', 'open pricing stop it']) assert.equal(isStop(s), true, s);
  for (const s of ['find non stop flights', 'click the bus stop link', 'open the wait list', 'no onions on the pizza', 'show cancelled orders', 'type no in the box']) assert.equal(isStop(s), false, s);
});

test('a correction replaces what came before it', () => {
  assert.equal(afterCorrection('open reddit no wait open hacker news'), 'open hacker news');
  assert.equal(afterCorrection('set the price to 400 actually make that 500'), 'set the price to 400 actually make that 500');
  assert.equal(afterCorrection('open reddit'), 'open reddit');
});

test('spoken domains', () => {
  assert.equal(spokenUrl('youxai dot app'), 'https://youxai.app');
  assert.equal(spokenUrl('github dot com slash trending'), 'https://github.com/trending');
  assert.equal(spokenUrl('my last invoice'), null);
});

test('a destructive control named in full goes to its card, and is never a reflex', () => {
  const page: SnapshotIndex = { e1: { kind: 'button', label: 'Submit booking', risk: 'destructive' }, e2: { kind: 'button', label: 'Delete', risk: 'destructive' }, e3: { kind: 'button', label: 'Delete', risk: 'destructive' }, e4: { kind: 'button', label: 'Find a table' } };
  assert.deepEqual(gatedElement('submit the booking', page), { id: 'e1', label: 'Submit booking' });
  assert.deepEqual(gatedElement('click on the submit booking button', page), { id: 'e1', label: 'Submit booking' });
  assert.equal(R('submit booking', page), null);
  assert.equal(R('click submit booking', page), null);
  for (const s of ['delete', 'submit the booking for tomorrow', "don't submit the booking", 'find a table', 'submit']) assert.equal(gatedElement(s, page), null, s);
});

test('an address one letter off a well known site opens the well known site', () => {
  assert.equal(knownSite('https://jithub.com/trending'), 'https://github.com/trending');
  assert.equal(knownSite('https://gitub.com'), 'https://github.com');
  assert.equal(knownSite('https://github.com/trending'), 'https://github.com/trending');
  assert.equal(knownSite('https://youxai.app'), 'https://youxai.app');
  assert.deepEqual(R('go to jithub.com/trending'), { kind: 'open', url: 'https://github.com/trending', name: 'jithub.com/trending' });
});
