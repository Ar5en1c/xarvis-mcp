// SPDX-License-Identifier: Apache-2.0
// The MiniWoB++ task list: every registry task is listed once, and every excluded task says why.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const list = JSON.parse(fs.readFileSync(path.join(ROOT, 'eval/miniwob/tasks.json'), 'utf8'));

test('MiniWoB++ task list: 125 registry tasks, exclusions only for drawn content or pointer gestures, each with a reason', () => {
  const names = list.tasks.map((t: any) => t.task);
  assert.equal(names.length, 125);
  assert.equal(new Set(names).size, 125);
  assert.equal(list.registryTasks, 125);
  const ex = list.tasks.filter((t: any) => !t.included);
  assert.equal(list.excluded, ex.length);
  assert.equal(list.included, 125 - ex.length);
  for (const t of ex) assert.match(t.excludedBecause, /canvas|SVG|drag|drawing|slider|resize|mouse|selection/i, t.task);
  for (const t of list.tasks.filter((x: any) => x.included)) assert.equal(t.excludedBecause, undefined, t.task);
  const reg = path.join(ROOT, 'eval/miniwob/vendor/registration.py');
  if (fs.existsSync(reg)) assert.deepEqual([...fs.readFileSync(reg, 'utf8').matchAll(/id="miniwob\/([a-z0-9-]+)-v1"/g)].map((m) => m[1]), names);
});
