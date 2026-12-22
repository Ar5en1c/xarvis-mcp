// SPDX-License-Identifier: Apache-2.0
// One spoken sentence through the whole path: audio, Chrome's recognizer, the session, the page.
import { openLiveChrome, speech } from './chrome.mjs'; import { sleep } from './browser.mjs';
const c = await openLiveChrome();
try {
  await c.page.goto(`${c.FX}/shop.html`); await c.page.bringToFront(); await sleep(300);
  await c.panel.click('#mic'); await c.panel.waitForFunction(() => document.getElementById('mic').getAttribute('aria-pressed') === 'true' || document.getElementById('liveState').textContent.length > 40, null, { timeout: 40000 });
  console.log('mic:', await c.panel.textContent('#liveState'));
  await c.panel.waitForFunction(() => document.getElementById('model').dataset.state === 'ready', null, { timeout: 60000 }); await sleep(1800);
  const t = await c.panel.evaluate((b) => window.__say(b), speech(process.argv[2] ?? 'Scroll down and then set the max price to five hundred and apply the filters'));
  await sleep(9000);
  for (const e of await c.panel.evaluate(() => window.__ev)) if (e.t > t.start - 100) console.log(String(Math.round(e.t - t.end)).padStart(6), e.type, e.text ?? e.what ?? e.state ?? `${e.action?.action ?? ''} ${e.label ?? ''} ${e.action?.value ?? ''} ${e.outcome ?? e.status ?? ''} ${e.summary ?? ''}`, e.ttftMs ? `ttft ${Math.round(e.ttftMs)}` : '');
  console.log(JSON.stringify(await c.page.evaluate(() => ({ y: scrollY, s: window.__fixture.state }))).slice(0, 400));
  await c.panel.screenshot({ path: 'eval/out/live-panel.png' });
} catch (e) { console.log('ERR', e.message); } finally { await c.close(); } process.exit(0);
