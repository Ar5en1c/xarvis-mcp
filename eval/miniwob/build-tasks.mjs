#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Writes eval/miniwob/tasks.json from the official registry (eval/miniwob/vendor/registration.py): every registered
// environment, in registry order, with included or the reason it is excluded. The reasons are written by hand below
// from reading each task page; nothing is filtered by pattern.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../../scripts/lib/paths.mjs';
import { VENDOR, registryIds } from '../../scripts/fetch-miniwob.mjs';

const reg = fs.readFileSync(path.join(VENDOR, 'registration.py'), 'utf8');
const ids = registryIds(reg);
const nondet = new Set([...reg.matchAll(/id="miniwob\/([^"]+)-v1",\s*entry_point="[^"]+",\s*nondeterministic=True/g)].map((m) => m[1]));

const SVG = 'the task content is drawn as SVG graphics (shapes, positions, angles or a menu) that a DOM snapshot of text and controls does not carry';
const FLIGHT = 'a FlightWoB environment (miniwob.envs.flightwob_envs), not a MiniWoB task page: it wraps a saved airline website in an iframe, and Xarvis snapshots do not enter iframes, so the agent would see no page at all; running it would also need that environment ported';
const EXCLUDED = {
  'count-sides': 'the shape is drawn on a <canvas>; a DOM-only agent cannot see it',
  'ascending-numbers': 'the numbers are placed inside an SVG drawing area; ' + SVG,
  'bisect-angle': 'needs clicking a point on an SVG angle; ' + SVG,
  'circle-center': 'needs clicking the center of an SVG circle; ' + SVG,
  'click-shape': SVG, 'count-shape': SVG, 'identify-shape': SVG,
  'find-midpoint': 'needs clicking a pixel midpoint between SVG points; ' + SVG,
  'grid-coordinate': 'needs clicking a coordinate on an SVG grid; ' + SVG,
  'right-angle': 'needs clicking a pixel point on SVG geometry; ' + SVG,
  'click-pie': 'the pie menu and every slice label are drawn as SVG by raphael.js and wheelnav.js; ' + SVG,
  'click-pie-nodelay': 'the pie menu and every slice label are drawn as SVG by raphael.js and wheelnav.js; ' + SVG,
  'number-checkboxes': 'the checkbox pattern to copy is given only as a PNG picture of a digit (common/special/checkbox-numbers), so the content is in image pixels',
  'drag-shapes': 'mouse drag of SVG shapes', 'drag-shapes-2': 'mouse drag of SVG shapes', 'drag-single-shape': 'mouse drag of an SVG shape',
  'drag-circle': 'mouse drag of an SVG circle', 'draw-circle': 'freehand drawing with the mouse', 'draw-line': 'freehand drawing with the mouse',
  'drag-box': 'mouse drag', 'drag-cube': 'mouse drag to rotate a CSS cube', 'drag-items': 'mouse drag to reorder (jQuery sortable)',
  'drag-items-grid': 'mouse drag to reorder (jQuery sortable)', 'drag-sort-numbers': 'mouse drag to reorder (jQuery sortable)',
  'daily-calendar': 'mouse drag to create a calendar block', 'hot-cold': 'needs mouse movement feedback (mousemove) to find a spot',
  'resize-textarea': 'mouse drag of the resize handle', 'use-slider': 'mouse drag of a jQuery UI slider', 'use-slider-2': 'mouse drag of jQuery UI sliders',
  'form-sequence': 'one step is a mouse drag of a jQuery UI slider',
  'highlight-text': 'needs a mouse text selection (highlight) gesture', 'highlight-text-2': 'needs a mouse text selection (highlight) gesture',
  'text-editor': 'needs a mouse text selection inside a rich text editor before styling it',
  'flight.Alaska': FLIGHT, 'flight.Alaska-auto': FLIGHT, 'flight.AA': FLIGHT,
};
const NOTES = {
  'stock-market': 'an SVG chart is drawn, but the current price is also plain text in #stock-price, which the task\'s scorer reads; included',
  'order-food': 'one of its two task variants names the food type only in the alt and title attributes of icon images, which Xarvis snapshots do not read; the other names items in text; included',
  'tic-tac-toe': 'X and O marks are CSS images; the board state is only in class names, which Xarvis does not read; included',
};
for (const k of [...Object.keys(EXCLUDED), ...Object.keys(NOTES)]) if (!ids.includes(k)) throw Error('not in registry: ' + k);
// Each page's own time limit: core.js sets 10 s and some pages override it at load. Kept here so the report does not
// need the vendored pages to count solves within the native limit.
const nativeLimitMs = (t) => {
  const f = path.join(VENDOR, 'html/miniwob', `${t}.html`);
  if (!fs.existsSync(f)) return null;
  const m = fs.readFileSync(f, 'utf8').match(/core\.EPISODE_MAX_TIME\s*=\s*(\d+)/);
  return m ? Number(m[1]) : 10000;
};
const tasks = ids.map((t) => ({ task: t, included: !EXCLUDED[t], ...(EXCLUDED[t] ? { excludedBecause: EXCLUDED[t] } : { nativeLimitMs: nativeLimitMs(t) }), ...(NOTES[t] ? { note: NOTES[t] } : {}), ...(nondet.has(t) ? { registryNondeterministic: true } : {}) }));
for (const t of tasks) if (t.included && !t.nativeLimitMs) throw Error('no task page for ' + t.task);
const out = {
  source: 'miniwob/registration.py at the pinned MiniWoB++ commit (see scripts/fetch-miniwob.mjs); every registered environment, in registry order',
  rule: 'A MiniWoB task is included unless finishing it needs content shown only as graphics (canvas, SVG or an image) or a pointer gesture other than a click (drag, draw, slider, resize, mouse movement, text selection). Tasks that need a keyboard key Xarvis does not send, a hover, or an icon, color or class name Xarvis does not read stay included and count as failures. The 3 FlightWoB environments in the same registry are a separate environment around an iframe and are not run. Every excluded task is listed with its reason; nothing else is filtered.',
  registryTasks: ids.length, included: tasks.filter((t) => t.included).length, excluded: tasks.filter((t) => !t.included).length,
  notInRegistry: 'button-delay, chase-circle, hover-shape, moving-items and simon-says have pages in miniwob/html but no registry entry, so they are not official tasks and are not run',
  tasks,
};
fs.writeFileSync(path.join(ROOT, 'eval/miniwob/tasks.json'), JSON.stringify(out, null, 1) + '\n');
console.log(`registry ${out.registryTasks}, included ${out.included}, excluded ${out.excluded}`);
