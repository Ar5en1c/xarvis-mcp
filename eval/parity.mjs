#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Snapshot parity between the two xarvis-mcp modes: the same page, the same viewport, the same arguments must give the
// same snapshot text from the extension (paired over the bridge, as eval/run-e2e.mjs runs it) and from the CDP driver
// (its own headless Chrome for Testing). Pages: the 8 compression fixtures and the 5 E2E fixtures, served on 127.0.0.1.
// Each page is snapshotted with no goal at the default budget and with a goal at 400 tokens (where ranking decides
// what stays). No model is loaded.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { ROOT } from '../scripts/lib/paths.mjs';
import { startLive, sleep, CFT, OUT } from './lib/live.mjs';
import { createCdpDriver } from '../bridge/drivers/cdp.mjs';

const log = (...a) => console.log('[parity]', ...a);
const PC = 18311, PE = 18312;
const live = await startLive({ label: 'parity', statics: [{ port: PC, root: path.join(ROOT, 'eval/compress/fixtures') }, { port: PE, root: path.join(ROOT, 'eval/fixtures') }], log });
const goals = JSON.parse(fs.readFileSync(path.join(ROOT, 'eval/compress/goals.json'), 'utf8'));
const E2E_GOALS = { 'onboarding.html': 'Fill in my work email.', 'shop.html': 'Add the Viper 15 Gaming laptop to the cart.', 'booking.html': 'Book a table in Lisbon.', 'table.html': 'Export the invoices as CSV.', 'jobs.html': 'Upload my resume and submit the application.' };
const pages = [
  ...[...new Set(goals.map((g) => g.page))].map((p) => ({ url: `http://127.0.0.1:${PC}/${p}`, goal: goals.find((g) => g.page === p).goal })),
  ...Object.entries(E2E_GOALS).map(([p, goal]) => ({ url: `http://127.0.0.1:${PE}/${p}`, goal })),
];
const vp = live.page.viewportSize();
// Windowed like the extension's browser by default: headless layout can differ by a few pixels of page height.
const HEADLESS = process.argv.includes('--headless');
const driver = await createCdpDriver({ executablePath: CFT, headless: HEADLESS, loopbackOnly: true, viewport: vp });
const rows = [];
try {
  for (const { url, goal } of pages) {
    await live.page.goto(url, { waitUntil: 'load' });
    await live.page.bringToFront();
    await driver.callTool('xarvis_navigate', { url });
    await sleep(800); // the table fixture adds its rows 400 ms after load
    for (const args of [{}, { goal, maxTokens: 400 }]) {
      const ext = await live.tool('xarvis_snapshot', { tab: url, ...args });
      const cdp = await driver.callTool('xarvis_snapshot', args);
      const same = ext.text === cdp.text;
      const noScroll = (t) => t.split('\n').filter((l) => !l.startsWith('scroll: ')).join('\n');
      const sameButScroll = noScroll(ext.text) === noScroll(cdp.text);
      let firstDiff = null;
      if (!same) {
        const a = ext.text.split('\n'), b = cdp.text.split('\n');
        const i = a.findIndex((l, k) => l !== b[k]);
        firstDiff = { line: i, extension: a[i], cdp: b[i] };
      }
      rows.push({ page: path.basename(url), goal: args.goal ?? null, maxTokens: args.maxTokens ?? 800, same, sameButScroll, tokens: { extension: ext.tokens, cdp: cdp.tokens }, elements: { extension: ext.elements, cdp: cdp.elements }, firstDiff });
      log(same ? 'SAME' : 'DIFF', path.basename(url), args.goal ? `goal@${args.maxTokens}` : 'no goal', same ? `${cdp.tokens} tok` : JSON.stringify(firstDiff));
    }
  }
} finally {
  await driver.close();
  await live.cleanup();
}
const same = rows.filter((r) => r.same).length, sameButScroll = rows.filter((r) => r.sameButScroll).length;
log(`${same}/${rows.length} snapshots identical across modes, ${sameButScroll}/${rows.length} identical apart from the scroll line (${pages.length} pages, viewport ${vp.width}x${vp.height}, CDP ${HEADLESS ? 'headless' : 'windowed'}, Chrome ${driver.version})`);
const gitHead = execSync('git rev-parse HEAD', { cwd: ROOT }).toString().trim();
const gitDirty = execSync('git status --porcelain', { cwd: ROOT }).toString().split('\n').filter(Boolean).length;
fs.writeFileSync(path.join(OUT, `parity${HEADLESS ? '-headless' : ''}.json`), JSON.stringify({ at: new Date().toISOString(), gitHead, gitDirty, viewport: vp, cdpHeadless: HEADLESS, chrome: driver.version, extension: live.info.machine.chrome, same, sameButScroll, total: rows.length, rows }, null, 1));
process.exit(same === rows.length ? 0 : 1);
