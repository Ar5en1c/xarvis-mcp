// SPDX-License-Identifier: Apache-2.0
// Validates the snapshot-compression fixtures: every gold selector in goals.json matches exactly one sized element, nothing
// touches the network, no console errors, and each page's accessibility snapshot is in the intended size band.
// Runs headless Chrome for Testing (throwaway profile, deleted on exit) against a tiny http server bound to 127.0.0.1.
// Usage: XARVIS_CHROME=/path/to/chrome node eval/compress/check-fixtures.mjs [--only <substring>] [--verbose]
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, 'fixtures');
const VIEW = { width: 1280, height: 800 };
const BAND = [25_000, 160_000];
const PAGES = ['job-application', 'pull-request', 'news-front', 'store-catalog', 'saas-table', 'issue-list', 'settings-modal', 'flight-results'].map((n) => `${n}.html`);
const INTERACTIVE = 'a, button, input, select, textarea, [role=button], [role=link], [role=checkbox], [role=switch], [role=tab], [role=option], [role=combobox], [role=menuitem]';
const args = process.argv.slice(2);
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : '';
const verbose = args.includes('--verbose');
// --emit-flags <file>: write the measured below_fold and occluded flags per goal (used to refresh goals.json)
const emitPath = args.includes('--emit-flags') ? args[args.indexOf('--emit-flags') + 1] : '';
const measured = {};
const DASHES = [String.fromCharCode(0x2013), String.fromCharCode(0x2014)];
const failures = [];
const fail = (page, msg) => failures.push(`${page}: ${msg}`);

// ---- static checks on goals.json
const goals = JSON.parse(fs.readFileSync(path.join(HERE, 'goals.json'), 'utf8'));
if (goals.length !== 48) fail('goals.json', `expected 48 goals, found ${goals.length}`);
if (new Set(goals.map((g) => g.id)).size !== goals.length) fail('goals.json', 'duplicate goal ids');
for (const g of goals) {
  for (const k of ['id', 'page', 'goal', 'gold', 'type', 'note']) if (g[k] === undefined) fail(g.id, `missing field ${k}`);
  if (!PAGES.includes(g.page)) fail(g.id, `unknown page ${g.page}`);
  if (!Array.isArray(g.gold) || g.gold.length < 1 || g.gold.length > 3) fail(g.id, 'gold must hold 1 to 3 selectors');
  if (!['literal', 'paraphrase', 'context', 'below-fold', 'occlusion'].includes(g.type)) fail(g.id, `bad type ${g.type}`);
}
for (const p of PAGES) {
  const mine = goals.filter((g) => g.page === p);
  const count = (t) => mine.filter((g) => g.type === t).length;
  if (mine.length !== 6) fail(p, `expected 6 goals, found ${mine.length}`);
  for (const t of ['literal', 'paraphrase', 'context']) if (count(t) !== 2) fail(p, `expected 2 ${t} goals, found ${count(t)}`);
}
// dashes anywhere in the files this check owns
for (const f of [...PAGES.map((p) => path.join(FIX, p)), path.join(FIX, 'shared.css'), path.join(HERE, 'goals.json'), fileURLToPath(import.meta.url)]) {
  const s = fs.readFileSync(f, 'utf8');
  if (DASHES.some((d) => s.includes(d))) fail(path.basename(f), 'contains an en or em dash');
}

// ---- local server (127.0.0.1 only)
const server = http.createServer((req, res) => {
  const name = path.basename(new URL(req.url, 'http://127.0.0.1').pathname) || 'index.html';
  const file = path.join(FIX, name);
  if (!file.startsWith(FIX) || !fs.existsSync(file)) { res.writeHead(404); res.end('not found'); return; }
  const type = name.endsWith('.css') ? 'text/css' : name.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8';
  res.writeHead(200, { 'content-type': type });
  res.end(fs.readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

const exe = process.env.XARVIS_CHROME;
const browser = await chromium.launch({ headless: true, ...(exe ? { executablePath: exe } : {}) });
const rows = [];
const hazardRows = [];
try {
  for (const name of PAGES) {
    if (only && !name.includes(only)) continue;
    const ctx = await browser.newContext({ viewport: VIEW, serviceWorkers: 'block' });
    const page = await ctx.newPage();
    let external = 0;
    const externalUrls = [];
    await page.route('**/*', (route) => {
      const u = new URL(route.request().url());
      if (u.hostname === '127.0.0.1') return route.continue();
      external++; externalUrls.push(route.request().url());
      return route.abort();
    });
    const consoleErrors = [];
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('pageerror', (e) => consoleErrors.push(String(e)));
    page.on('requestfailed', (r) => { if (!r.url().startsWith(origin) && !r.url().startsWith('data:')) { /* counted by the route */ } });
    await page.goto(`${origin}/${name}`, { waitUntil: 'load' });
    await page.waitForLoadState('load');

    // size and counts (default state, unscrolled)
    const elementCount = await page.evaluate(() => {
      let n = 0;
      const walk = (root) => { for (const el of root.querySelectorAll('*')) { n++; if (el.shadowRoot) walk(el.shadowRoot); } };
      walk(document);
      return n;
    });
    const interactiveCount = await page.locator(INTERACTIVE).count();
    let mode = 'ai';
    let snap;
    try { snap = await page.ariaSnapshot({ mode: 'ai' }); } catch { mode = 'body-fallback'; snap = await page.locator('body').ariaSnapshot(); }
    const ariaChars = snap.length;
    if (ariaChars < BAND[0] || ariaChars > BAND[1]) fail(name, `aria snapshot is ${ariaChars} chars, outside ${BAND[0]} to ${BAND[1]}`);

    // hazard survey
    const hz = await page.evaluate((INTER) => {
      const deepAt = (x, y) => { let el = document.elementFromPoint(x, y); while (el && el.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(x, y); if (!inner || inner === el) break; el = inner; } return el; };
      const all = []; const walk = (root) => { for (const el of root.querySelectorAll('*')) { all.push(el); if (el.shadowRoot) walk(el.shadowRoot); } }; walk(document);
      const inter = all.filter((e) => e.matches(INTER));
      let occludedInteractive = 0;
      for (const e of inter) {
        const r = e.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
        const t = deepAt(x, y);
        if (t && !(t === e || e.contains(t) || (t.closest && t.closest('label') && t.closest('label').control === e))) occludedInteractive++;
      }
      const styleOf = (e) => getComputedStyle(e);
      const hiddenDup = all.filter((e) => styleOf(e).display === 'none' && e.querySelector && e.querySelector('a, button') && !e.hidden).length;
      const iconOnly = inter.filter((e) => !(e.textContent || '').trim() && !e.value && (e.getAttribute('aria-label') || e.getAttribute('title')) && e.matches('a, button, [role=button]')).length;
      const clickNoRole = all.filter((e) => {
        if (e.matches('a, button, input, select, textarea, label, option, summary, [role], [tabindex], html, body')) return false;
        if (e.closest('a, button, label, [role=button], [role=option]')) return false;
        const s = styleOf(e).cursor; const p = e.parentElement ? styleOf(e.parentElement).cursor : '';
        return s === 'pointer' && p !== 'pointer' && e.getBoundingClientRect().width > 0;
      }).length;
      const shadow = all.filter((e) => e.shadowRoot).length;
      const srOnly = all.filter((e) => e.classList.contains('sr-only')).length;
      const disabled = all.filter((e) => e.matches('button:disabled, input:disabled, select:disabled')).length;
      const withId = inter.filter((e) => e.id).length;
      return { occludedInteractive, hiddenDup, iconOnly, clickNoRole, shadow, srOnly, disabled, interTotal: inter.length, withId, scrollY: window.scrollY };
    }, INTERACTIVE);
    if (hz.scrollY !== 0) fail(name, 'page is not at scroll 0 in the default state');

    // gold checks, default (unscrolled) state
    const mine = goals.filter((g) => g.page === name);
    let goldOk = 0, goldTotal = 0, belowFold = 0, occluded = 0;
    for (const g of mine) {
      let bf = null, oc = null, ok = true;
      for (const sel of g.gold) {
        goldTotal++;
        const loc = page.locator(sel);
        const n = await loc.count();
        if (n !== 1) { fail(g.id, `selector ${sel} matches ${n} elements`); ok = false; continue; }
        const box = await loc.boundingBox();
        if (!box || box.width <= 0 || box.height <= 0) { fail(g.id, `${sel} has no size`); ok = false; continue; }
        const info = await loc.evaluate((el, vh) => {
          const deepAt = (x, y) => { let t = document.elementFromPoint(x, y); while (t && t.shadowRoot) { const inner = t.shadowRoot.elementFromPoint(x, y); if (!inner || inner === t) break; t = inner; } return t; };
          const r = el.getBoundingClientRect();
          const x = r.left + r.width / 2, y = r.top + r.height / 2;
          let occ = false;
          if (y >= 0 && y < vh && x >= 0 && x < innerWidth) { const t = deepAt(x, y); occ = !(t === el || el.contains(t) || (t && t.closest && t.closest('label') && t.closest('label').control === el)); }
          return { top: r.top, occ, inModal: !!el.closest('[aria-modal=true]'), hasId: !!el.id };
        }, VIEW.height);
        const b = info.top >= VIEW.height;
        bf = bf === null ? b : bf && b;
        oc = oc === null ? info.occ : oc || info.occ;
        if (!sel.startsWith('#')) fail(g.id, `gold selector ${sel} should be an id selector`);
        if (name === 'settings-modal.html' && !info.inModal) fail(g.id, 'settings goal gold is not inside the open modal');
        g._inModal = info.inModal;
      }
      measured[g.id] = { below_fold: !!bf, occluded: !!oc };
      if (ok) goldOk++;
      if (bf) belowFold++;
      if (oc) occluded++;
      if (typeof g.below_fold === 'boolean' && g.below_fold !== !!bf) fail(g.id, `below_fold declared ${g.below_fold}, measured ${!!bf}`);
      if (typeof g.occluded === 'boolean' && g.occluded !== !!oc) fail(g.id, `occluded declared ${g.occluded}, measured ${!!oc}`);
      if (verbose) console.log(`  ${g.id}: below_fold=${!!bf} occluded=${!!oc} ${g.gold.join(' ')}`);
    }

    // separate check: scrollIntoView each gold, it must become visible and keep nonzero size
    for (const g of mine) for (const sel of g.gold) {
      const loc = page.locator(sel);
      if ((await loc.count()) !== 1) continue;
      await loc.scrollIntoViewIfNeeded();
      const b = await loc.boundingBox();
      if (!b || b.width <= 0 || b.height <= 0) fail(g.id, `${sel} has no size after scrollIntoView`);
    }
    if (external) fail(name, `${external} non-local requests: ${externalUrls.slice(0, 3).join(', ')}`);
    if (consoleErrors.length) fail(name, `${consoleErrors.length} console errors: ${consoleErrors.slice(0, 2).join(' | ')}`);
    rows.push({ page: name, elements: elementCount, interactive: interactiveCount, ariaChars, mode, gold: `${goldOk}/${mine.length}`, belowFold, occluded, external, errors: consoleErrors.length, idPct: Math.round((100 * hz.withId) / hz.interTotal) });
    hazardRows.push({ page: name, ...hz });
    if (hz.withId / hz.interTotal < 0.9) fail(name, `only ${hz.withId}/${hz.interTotal} interactive elements have an id`);
    await ctx.close();
  }
} finally {
  await browser.close();
  server.close();
}

// ---- cross-page requirements
if (!only) {
  const bfGoals = rows.reduce((a, r) => a + r.belowFold, 0);
  if (bfGoals < 8) fail('set', `only ${bfGoals} goals have gold below the first viewport (need 8)`);
  const settings = goals.filter((g) => g.page === 'settings-modal.html');
  if (settings.filter((g) => g._inModal).length < 2) fail('settings-modal.html', 'fewer than 2 goals have gold in the open modal');
  const any = (k) => hazardRows.some((h) => h[k] > 0);
  for (const [k, label] of [['hiddenDup', 'display:none duplicate nav'], ['occludedInteractive', 'occluded element'], ['iconOnly', 'icon-only button'], ['clickNoRole', 'clickable element without role'], ['shadow', 'open shadow root'], ['srOnly', 'visually hidden text'], ['disabled', 'disabled control']]) if (!any(k)) fail('set', `no page has the hazard: ${label}`);
}

if (emitPath) fs.writeFileSync(emitPath, JSON.stringify(measured, null, 1));

// ---- summary
const cols = [['page', 'page', 22], ['elements', 'elements', 8], ['interactive', 'interactive', 11], ['ariaChars', 'aria chars', 10], ['mode', 'mode', 13], ['gold', 'gold ok', 7], ['belowFold', 'below fold', 10], ['occluded', 'occluded', 8], ['idPct', 'ids %', 5], ['external', 'ext req', 7], ['errors', 'console err', 11]];
const line = (r) => cols.map(([k, , w]) => String(r[k]).padEnd(w)).join(' ');
console.log('\nSummary (viewport 1280x800)');
console.log(cols.map(([, h, w]) => h.padEnd(w)).join(' '));
console.log(cols.map(([, , w]) => '-'.repeat(w)).join(' '));
for (const r of rows) console.log(line(r));
console.log('\nHazards per page');
const hc = [['page', 22], ['hiddenDup', 9], ['occludedInteractive', 19], ['iconOnly', 8], ['clickNoRole', 11], ['shadow', 6], ['srOnly', 6], ['disabled', 8]];
console.log(hc.map(([k, w]) => k.padEnd(w)).join(' '));
for (const h of hazardRows) console.log(hc.map(([k, w]) => String(h[k]).padEnd(w)).join(' '));
console.log(`\n${failures.length ? 'FAIL' : 'PASS'}: ${failures.length} problem(s)`);
for (const f of failures) console.log(`  ${f}`);
process.exit(failures.length ? 1 : 0);
