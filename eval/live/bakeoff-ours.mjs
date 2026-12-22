// SPDX-License-Identifier: Apache-2.0
// The model in the extension on the 48 page and command pairs, prompted exactly as in a live session: page read ahead, then the command. First action only.
import fs from 'node:fs'; import path from 'node:path';
import { ROOT, MODEL_DIR } from '../../scripts/lib/paths.mjs'; import { buildMessages } from '../../extension/src/contract/prompt.ts'; import { openExtension, loadModel } from './browser.mjs';
// PART=0 or 1 runs one half of the pages; the halves are written to separate files.
const PART = process.env.PART, all = JSON.parse(fs.readFileSync(path.join(ROOT, 'eval/out/bakeoff-cands.json'), 'utf8')), G = PART === undefined ? all : all.slice(PART * 24, PART * 24 + 24), out = [], b = await openExtension();
const READY = '{"thought":"No task was given yet.","action":"ask_user","target":null,"value":"What should I do on this page?","requires_approval":false}'; // background.ts
const ahead = (page, task, more) => [...buildMessages('(the user will say it next)', 1, 12, [], page), { role: 'assistant', content: READY }, { role: 'user', content: `${more ? `Also on the page:\n${more}\n` : ''}TASK: ${task}` }];
try {
  const st = await loadModel(b.panel); console.log('ready', JSON.stringify(st.adapter));
  const gen = (messages, o) => b.panel.evaluate((m) => chrome.runtime.sendMessage(m), { to: 'offscreen', type: 'generate', messages, maxNewTokens: 96, turbo: true, ...o });
  let last = '';
  for (const g of G) {
    if (g.text !== last) { const r = await gen(ahead(g.text, ''), { readAhead: true, maxNewTokens: 1 }); last = g.text; console.log(g.page, 'page read', Math.round(r.ms), 'ms', r.promptTokens, 'tokens'); }
    const r = await gen(ahead(g.text, g.goal, g.more), { keepPage: true }); let a = null; try { a = JSON.parse(r.text); } catch {}
    out.push({ id: g.id, type: g.type, listed: g.right.length > 0, ok: !!a && g.right.includes(a.target), action: a?.action, target: a?.target, value: a?.value, right: g.right, ms: Math.round(r.ms), ttft: Math.round(r.ttftMs), tokens: r.tokens, reused: r.reusedTokens, prompt: r.promptTokens, err: r.error }); if (process.env.V) console.log(g.id, Math.round(r.ms), 'ttft', Math.round(r.ttftMs), 'tok', r.tokens, 'reused', r.reusedTokens, '/', r.promptTokens, r.text.slice(0, 120));
  }
} finally { await b.close(); }
fs.writeFileSync(path.join(ROOT, `eval/out/bakeoff-ours${PART ?? ''}.json`), JSON.stringify({ at: new Date().toISOString(), model: MODEL_DIR.split('/').slice(-2).join('/'), results: out }, null, 1));
const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1], L = out.filter((x) => x.listed);
console.log(`right ${out.filter((x) => x.ok).length}/${out.length}, of listed ${L.filter((x) => x.ok).length}/${L.length}; median ${med(out.map((x) => x.ms))} ms, first token ${med(out.map((x) => x.ttft))} ms, ${med(out.map((x) => x.tokens))} tokens`);
for (const x of out) if (!x.ok) console.log(' miss', x.id, x.listed ? '' : '(not listed)', x.action, x.target, JSON.stringify(x.value ?? '').slice(0, 60), 'want', x.right.join(','));
process.exit(0);
