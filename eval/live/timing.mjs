// SPDX-License-Identifier: Apache-2.0
// Where one step's time goes, on the fixture pages' real prompts: cold prompt, saved system prompt, and a follow-up on a page already read.
import fs from 'node:fs'; import path from 'node:path';
import { ROOT } from '../../scripts/lib/paths.mjs';
import { buildMessages } from '../../extension/src/contract/prompt.ts';
import { openExtension, loadModel, sleep } from './browser.mjs';
const PAGES = { 'onboarding.html': 'Create the workspace: full name Jane Doe, work email jane.doe@acme.io, password Sunrise2026!, then go to the next step.', 'shop.html': 'Filter to laptops under $500 and add the Viper 15 Gaming laptop to the cart.', 'booking.html': 'Book a table in Lisbon at Casa Azul on 2026-12-24 for 4 guests with outdoor seating.', 'jobs.html': 'Apply as Sam Rivera, email sam.rivera@example.com, phone 555-555-0142, 6-9 years of experience, open to relocation.' };
const b = await openExtension(); const out = [];
try {
  const st = await loadModel(b.panel); console.log('model ready', st.adapter, st.loadMs, 'ms');
  const gen = (messages, o = {}) => b.panel.evaluate((m) => chrome.runtime.sendMessage(m), { to: 'offscreen', type: 'generate', messages, maxNewTokens: 96, turbo: true, ...o });
  const show = (r) => { out.push(r); console.log(JSON.stringify(r)); };
  const rec = (file, k, g) => show({ file, k, prompt: g.promptTokens, reused: g.reusedTokens, ttft: Math.round(g.ttftMs), ms: Math.round(g.ms), tok: g.tokens, tau: g.tau && +g.tau.toFixed(2), off: g.draftOff, text: g.text, err: g.error });
  const WAIT = '{"thought":"No task was given yet.","action":"ask_user","target":null,"value":"What should I do on this page?","requires_approval":false}';
  for (const [file, task] of Object.entries(PAGES)) {
    await b.page.goto(`${b.FX}/${file}`); await sleep(400);
    const snap = await b.sw.evaluate(async (u) => { const t = (await chrome.tabs.query({})).find((x) => x.url?.startsWith(u)); return chrome.tabs.sendMessage(t.id, { to: 'content', type: 'snapshot' }); }, b.FX);
    // B: contract prompt, then the live state is continued.
    rec(file, 'B1', await gen(buildMessages(task, 1, 12, [], snap.text), { keepPage: true }));
    for (const k of ['B2', 'B3', 'B4']) rec(file, k, await gen([], { continueWith: 'ok. Next step.', keepPage: true }));
    // C: the page is read before the task is known; the task arrives as the answer to the model's own question.
    const pre = [...buildMessages('(the user will say it next)', 1, 12, [], snap.text), { role: 'assistant', content: WAIT }];
    const g0 = await gen([...pre, { role: 'user', content: 'TASK: ' }], { readAhead: true, maxNewTokens: 1 });
    rec(file, 'C0', g0);
    rec(file, 'C1', await gen([...pre, { role: 'user', content: `TASK: ${task}` }], { keepPage: true }));
    for (const k of ['C2', 'C3', 'C4']) rec(file, k, await gen([], { continueWith: 'ok. Next step.', keepPage: true }));
  }
} finally { await b.close(); }
fs.mkdirSync(path.join(ROOT, 'eval/out'), { recursive: true }); fs.writeFileSync(path.join(ROOT, 'eval/out/live-timing.json'), JSON.stringify(out, null, 1)); process.exit(0);
