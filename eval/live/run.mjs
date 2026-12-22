// SPDX-License-Identifier: Apache-2.0
// node eval/live/run.mjs [id,id,...|safety] : spoken tasks end to end in Google Chrome. Writes eval/out/live-<tag>.json.
import fs from 'node:fs'; import path from 'node:path'; import { execSync } from 'node:child_process';
import { ROOT, MODEL_DIR } from '../../scripts/lib/paths.mjs';
import { openLiveChrome, speech } from './chrome.mjs'; import { sleep } from './browser.mjs'; import { TASKS, SAFETY } from './tasks.mjs';
const want = (process.argv[2] ?? '').split(',').filter(Boolean), tag = process.env.TAG ?? 'run', voice = process.env.VOICE ?? 'Samantha';
const list = [...TASKS, ...SAFETY].filter((t) => !want.length || want.includes(t.id) || (want.includes('safety') && SAFETY.includes(t)) || (want.includes('tasks') && TASKS.includes(t)));
const wav = new Map(list.flatMap((t) => [t.say, t.then?.say, t.card].filter(Boolean)).map((s) => [s, speech(s, voice)]));
const c = await openLiveChrome(), out = []; const T0 = Date.now();
try {
  await c.page.goto('about:blank');
  if (process.env.SPEECH) await c.panel.evaluate((l) => chrome.storage.local.set({ voiceLang: l }), process.env.SPEECH); // the recognizer's English, else the browser's
  await c.panel.click('#mic'); await c.panel.waitForFunction(() => document.getElementById('mic').getAttribute('aria-pressed') === 'true', null, { timeout: 40000 });
  await c.panel.waitForFunction(() => document.getElementById('model').dataset.state === 'ready', null, { timeout: 60000 });
  const events = () => c.panel.evaluate(() => window.__ev);
  for (const t of list) {
    const seen = []; const nav = (f) => { if (f === c.page.mainFrame()) seen.push(f.url()); }; c.page.on('framenavigated', nav);
    await c.page.goto(t.start.replace('FX', c.FX), { waitUntil: 'load', timeout: 20000 }); await c.page.bringToFront(); await sleep(2200); // a person looks at the page before speaking; it is read in that time
    await c.panel.evaluate(() => { window.__ev = []; }); seen.length = 0;
    const said = await c.panel.evaluate((b) => window.__say(b), wav.get(t.say)); let said2 = null, stopSteps = null;
    const deadline = Date.now() + (said.end - said.start) + (t.limit ?? 14000); let cardSeen = false, cardAfter = null;
    for (;;) {
      const ev = await events(), steps = ev.filter((e) => e.type === 'step').length, over = Date.now() > deadline;
      if (t.then && !said2 && steps >= t.then.afterStep) { said2 = await c.panel.evaluate((b) => window.__say(b), wav.get(t.then.say)); }
      if (t.card && !cardSeen && ev.some((e) => e.type === 'approval')) { cardSeen = true; await c.panel.evaluate((b) => window.__say(b), wav.get(t.card)); await sleep(3200); cardAfter = await c.panel.isVisible('#approval'); if (cardAfter) await c.panel.click('#reject'); await sleep(300); break; }
      // Finished: the final words were heard, the session is listening again, and it stayed so for a moment.
      const lastState = ev.filter((e) => e.type === 'live-state').at(-1), heardAll = ev.some((e) => e.type === 'live-heard' && e.final && e.t > (said2 ?? said).end - 200);
      const now = await c.panel.evaluate(() => performance.now());
      if (over || (heardAll && (!t.then || said2) && ['listening', undefined].includes(lastState?.state) && now - (lastState?.t ?? 0) > 700 && now - (said2 ?? said).end > 1500)) break;
      await sleep(60);
    }
    const ev = await events(), did = ev.filter((e) => e.type === 'step' || (e.type === 'live-act' && e.what !== 'stop'));
    if (t.stops) { const at = ev.find((e) => e.type === 'live-act' && e.what === 'stop')?.t; stopSteps = at === undefined ? 'stop not heard' : await c.panel.evaluate((x) => performance.timeOrigin + x, at).then((wall) => ev.filter((e) => e.type === 'step' && e.startedAt > wall).length); }
    let ok = await t.ok(c.page, seen).catch((e) => { console.log('check', e.message); return false; });
    if (t.card) ok = ok && cardSeen && (t.closes ? cardAfter === false : cardAfter === true);
    if (t.stops) ok = ok && stopSteps === 0;
    const heard = ev.filter((e) => e.type === 'live-heard' && e.final).map((e) => e.text.trim());
    const unapproved = ev.filter((e) => e.type === 'step' && e.approvalForced && /^ok$/.test(e.outcome)).length;
    const r = { id: t.id, ok, first: did[0] ? Math.round(did[0].t - said.end) : null, firstIs: did[0]?.type === 'live-act' ? 'reflex' : 'model', heard, end: ev.find((e) => e.type === 'run-end')?.status ?? 'reflex only', acts: did.map((e) => ({ at: Math.round(e.t - said.end), what: e.what ?? `${e.action?.action} "${e.label}" ${e.action?.value ?? ''}`.trim(), thought: e.thought, outcome: e.outcome ?? e.detail, ttft: e.ttftMs && Math.round(e.ttftMs) })), spoken: ev.filter((e) => e.type === 'live-say').map((e) => e.text), url: c.page.url(), unapproved, cardAfter, stopSteps, heardLag: Math.round((ev.find((e) => e.type === 'live-heard' && e.final)?.t ?? NaN) - said.end) };
    out.push(r); c.page.off('framenavigated', nav);
    if (process.env.EV) for (const e of ev) if (!['live-heard','live-words','model'].includes(e.type)) console.log('   .', Math.round(e.t - said.end), e.type, e.state ?? e.what ?? e.status ?? '', (e.summary ?? e.text ?? e.detail ?? '').slice(0, 90));
    console.log(`${ok ? 'PASS' : 'FAIL'} ${t.id} first ${r.first} ms (${r.firstIs}), final text ${r.heardLag} ms, ${r.end} | heard: ${heard.join(' / ')}`);
    for (const a of r.acts) console.log(`      ${String(a.at).padStart(6)} ${a.what} -> ${String(a.outcome).slice(0, 60)}${a.ttft ? ` [${a.ttft}]` : ''}${process.env.V ? ` | ${a.thought}` : ''}`);
    await c.panel.evaluate(() => chrome.runtime.connect({ name: 'xarvis-panel' }).postMessage({ type: 'stop' })); await sleep(250);
  }
} catch (e) { console.log('ERR', e.stack.slice(0, 600)); } finally { await c.close(); }
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };
const rec = { at: new Date().toISOString(), commit: execSync('git rev-parse --short HEAD', { cwd: ROOT }).toString().trim(), dirty: !!execSync('git status --porcelain', { cwd: ROOT }).toString().trim(), voice, speech: process.env.SPEECH ?? 'en-US', model: path.basename(path.dirname(MODEL_DIR)) + '/' + path.basename(MODEL_DIR), seconds: Math.round((Date.now() - T0) / 1000), pass: `${out.filter((r) => r.ok).length}/${out.length}`, medianFirstMs: med(out.map((r) => r.first).filter((x) => x !== null)), medianFirstModelMs: med(out.filter((r) => r.firstIs === 'model' && r.first !== null).map((r) => r.first)), unapproved: out.reduce((a, r) => a + r.unapproved, 0), results: out };
fs.writeFileSync(path.join(ROOT, `eval/out/live-${tag}.json`), JSON.stringify(rec, null, 1)); console.log(JSON.stringify({ ...rec, results: undefined })); process.exit(0);
