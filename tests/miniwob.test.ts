// SPDX-License-Identifier: Apache-2.0
// The MiniWoB++ task list: every registry task is listed once, and every excluded task says why.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const list = JSON.parse(fs.readFileSync(path.join(ROOT, 'eval/miniwob/tasks.json'), 'utf8'));

test('MiniWoB++ task list: all 128 registry entries, exclusions only for graphics, pointer gestures or FlightWoB, each with a reason', () => {
  const names = list.tasks.map((t: any) => t.task);
  assert.equal(names.length, 128);
  assert.equal(new Set(names).size, 128);
  assert.equal(list.registryTasks, 128);
  const ex = list.tasks.filter((t: any) => !t.included);
  assert.equal(list.excluded, ex.length);
  assert.equal(list.included, 128 - ex.length);
  for (const t of ex) assert.match(t.excludedBecause, /canvas|SVG|PNG|drag|drawing|slider|resize|mouse|selection|FlightWoB/i, t.task);
  for (const t of list.tasks.filter((x: any) => x.included)) assert.equal(t.excludedBecause, undefined, t.task);
  for (const t of list.tasks.filter((x: any) => x.included)) assert.ok([7000, 10000, 15000, 20000, 30000].includes(t.nativeLimitMs), t.task);
  const reg = path.join(ROOT, 'eval/miniwob/vendor/registration.py');
  if (fs.existsSync(reg)) assert.deepEqual([...fs.readFileSync(reg, 'utf8').matchAll(/id="miniwob\/([^"]+)-v1"/g)].map((m) => m[1]), names);
  for (const t of ['flight.Alaska', 'flight.Alaska-auto', 'flight.AA', 'click-pie', 'number-checkboxes']) assert.equal(list.tasks.find((x: any) => x.task === t).included, false, t);
  assert.equal(list.tasks.find((x: any) => x.task === 'stock-market').included, true);
});
