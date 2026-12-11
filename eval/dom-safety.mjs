#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// DOM safety cases for the content script, run on the real domObserver.ts and actionExecutor.ts in headless Chrome for
// Testing (temp profile, deleted on exit). Pages are served from memory by request interception: no network at all.
// Each case is markup that once slipped past the destructive gate, or a widget that commits an option without a click.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { ROOT } from '../scripts/lib/paths.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-dom-'));
const entry = path.join(dir, 'entry.ts');
fs.writeFileSync(entry, `import { takeSnapshot, snapshotGen } from ${JSON.stringify(path.join(ROOT, 'extension/src/content/domObserver.ts'))};
import { execute } from ${JSON.stringify(path.join(ROOT, 'extension/src/content/actionExecutor.ts'))};
(window as any).X = { takeSnapshot, snapshotGen, execute };`);
await build({ entryPoints: [entry], bundle: true, format: 'iife', outfile: path.join(dir, 'x.js'), logLevel: 'error' });
const X = fs.readFileSync(path.join(dir, 'x.js'), 'utf8');

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
await page.route('**/*', (rt) => rt.fulfill({ contentType: 'text/html', body: current }));
let current = '';

/** A combobox whose option clicks never stick: it commits only on Enter (the active option) or, if asked, on blur. */
const widget = (shadow, blurCommits) => `<button id="next">Next</button><script>
function build(root){
  root.innerHTML = '<label for="c">Reason</label><input id="c" role="combobox" aria-controls="lb" aria-expanded="false"><ul id="lb" role="listbox" hidden><li role="option">Keep</li><li role="option">Delete account</li></ul>';
  const inp = root.querySelector('#c'), lb = root.querySelector('#lb'), opts = [...lb.children]; let act = 0;
  const open = () => { lb.hidden = false; inp.setAttribute('aria-expanded', 'true'); };
  const close = () => { lb.hidden = true; inp.setAttribute('aria-expanded', 'false'); };
  inp.addEventListener('mousedown', open); inp.addEventListener('click', open);
  inp.addEventListener('input', () => { open(); const i = opts.findIndex((o) => o.textContent.toLowerCase().includes(inp.value.toLowerCase())); act = i < 0 ? 0 : i; });
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') act = Math.min(act + 1, opts.length - 1);
    if (e.key === 'Escape') close();
    if (e.key === 'Enter' && !lb.hidden) { inp.value = opts[act].textContent; window.committed = inp.value; close(); }
  });
  ${blurCommits ? "inp.addEventListener('blur', () => { if (!lb.hidden) { inp.value = opts[act].textContent; window.committed = inp.value; close(); } });" : ''}
}
${shadow ? "const h = document.createElement('div'); document.body.append(h); build(h.attachShadow({ mode: 'open' }));" : "const d = document.createElement('div'); document.body.append(d); build(d);"}
</script>`;

async function load(html) {
  current = `<!doctype html><html><body>${html}</body></html>`;
  await page.goto(`http://127.0.0.1:9/${Math.random()}`);
  await page.addScriptTag({ content: X });
}
/** Snapshot, then run one action on the first element of `kind`. */
const actOn = (kind, action, value, approved = false) => page.evaluate(async ([kind, action, value, approved]) => {
  const snap = window.X.takeSnapshot();
  const id = Object.keys(snap.index).find((k) => snap.index[k].kind === kind);
  const line = snap.text.split('\n').find((l) => l.startsWith(`[${id}]`));
  const r = await window.X.execute({ thought: '', action, target: id, value, requires_approval: false }, approved, { gen: window.X.snapshotGen(), label: approved ? snap.index[id].label : undefined });
  return { line, r, committed: window.committed ?? null, log: window.log ?? null };
}, [kind, action, value, approved]);

const results = [];
const check = (name, ok, got) => { results.push({ name, ok, got }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `\n     ${JSON.stringify(got)}`}`); };

try {
  await load('<select aria-label="Account" onchange="window.log=this.value"><option>Keep</option><option>Delete account</option></select>');
  let g = await actOn('select', 'select', 'Delete account');
  check('select with no whitespace between options is destructive and pauses', /risk="destructive"/.test(g.line) && g.r.needsApproval && g.log === null, g);

  await load('<button onclick="window.log=1">Remove<span>2</span></button>');
  g = await actOn('button', 'click', '');
  check('button text glued to a badge ("Remove2") pauses', g.r.needsApproval && g.log === null, g);

  await load('<select aria-label="Account" onchange="window.log=this.value"><option label="Keep" value="k"></option><option label="Delete account" value="d"></option></select>');
  g = await actOn('select', 'select', 'Delete account');
  check('options named by their label attribute are listed and classified', /opts=\["Keep","Delete account"\]/.test(g.line) && /risk="destructive"/.test(g.line) && g.r.needsApproval, g);

  await load('<form onsubmit="window.log=1;return false"><input aria-label="Note"><button><svg width="8" height="8"></svg></button></form>');
  g = await actOn('button', 'click', '');
  check('unlabeled submit button in a form pauses', /risk="destructive"/.test(g.line) && g.r.needsApproval && g.log === null, g);

  await load('<form onsubmit="window.log=1;return false"><input aria-label="Note"><input type="submit"></form>');
  g = await actOn('button', 'click', '');
  check('value-less input type=submit is labeled Submit and pauses', /label="Submit" risk="destructive"/.test(g.line) && g.r.needsApproval && g.log === null, g);

  await load('<select aria-label="Folder" onchange="window.log=this.selectedOptions[0].textContent"><option value="archive">Delete everything</option><option>Archive</option></select>');
  g = await actOn('select', 'select', 'Archive', true);
  check('approved select picks the option text shown, never a matching value attribute', g.r.ok && g.log === 'Archive', g);

  for (const shadow of [false, true]) {
    await load(widget(shadow, false));
    g = await actOn('combobox', 'select', 'Keep');
    check(`${shadow ? 'shadow DOM' : 'light DOM'} combobox: keyboard repair never commits a destructive option`, g.committed !== 'Delete account' && !g.r.ok, g);
  }

  for (const shadow of [false, true]) {
    await load(widget(shadow, true));
    g = await actOn('combobox', 'fill', 'del');
    await page.evaluate(() => document.getElementById('next').focus());
    const committed = await page.evaluate(() => window.committed ?? null);
    check(`${shadow ? 'shadow DOM' : 'light DOM'} combobox that commits on blur: a fill leaves no list open to commit`, committed !== 'Delete account', { ...g, committedAfterBlur: committed });
  }
} finally {
  await browser.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} DOM safety cases pass`);
fs.mkdirSync(path.join(ROOT, 'eval/out'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'eval/out/dom-safety.json'), JSON.stringify({ at: new Date().toISOString(), results }, null, 1));
process.exit(failed ? 1 : 0);
