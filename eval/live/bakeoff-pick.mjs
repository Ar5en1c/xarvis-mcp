// SPDX-License-Identifier: Apache-2.0
// d1 inside the extension on the 48 commands, asked with the agent's own question. Compares each pick with llama.cpp's on the same file.
import fs from 'node:fs'; import path from 'node:path';
import { ROOT, PORTS, PICK_FILE } from '../../scripts/lib/paths.mjs'; import { pickQuestion, isPick, PICK_MIN, PICK_SURE } from '../../extension/src/live/pick.ts'; import { openExtension, loadModel } from './browser.mjs';
const R = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, 'eval/out', f), 'utf8')), G = R('bakeoff-cands.json'), native = new Map(R('bakeoff-d1all-text.json').results.map((x) => [x.id, x])), ours = new Map([...R('bakeoff-ours0.json').results, ...R('bakeoff-ours1.json').results].map((x) => [x.id, x]));
const b = await openExtension(), out = []; let st;
try {
  await loadModel(b.panel);
  const send = (m) => b.panel.evaluate((x) => chrome.runtime.sendMessage(x), { to: 'offscreen', ...m });
  st = await send({ type: 'load-picker', url: `http://127.0.0.1:${PORTS.model}/pick/${path.basename(PICK_FILE)}`, opfs: false }); console.log('picker', JSON.stringify(st.picker));
  for (const g of G) { const r = await send({ type: 'pick', question: pickQuestion(g.goal, g) }); out.push({ id: g.id, type: g.type, listed: g.right.length > 0, ok: r.ok && g.right.includes(r.choice), choice: r.choice, p: r.p, ms: r.ms, tokens: r.promptTokens, asked: isPick(g.goal), native: native.get(g.id).answer, err: r.error }); }
} finally { await b.close(); }
fs.writeFileSync(path.join(ROOT, 'eval/out/bakeoff-pick.json'), JSON.stringify({ at: new Date().toISOString(), model: path.basename(PICK_FILE), picker: st?.picker, results: out }, null, 1));
const n = (f, a = out) => a.filter(f).length, med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
console.log(`right ${n((x) => x.ok)}/${out.length} (${['literal', 'paraphrase', 'context'].map((t) => `${t} ${n((x) => x.ok && x.type === t)}`).join(', ')}), same pick as llama.cpp ${n((x) => x.choice === x.native)}; median ${med(out.map((x) => x.ms))} ms, ${med(out.map((x) => x.tokens))} tokens`);
for (const t of [PICK_MIN, PICK_SURE]) console.log(`  at least ${t} sure: ${n((x) => x.p >= t)}, right ${n((x) => x.p >= t && x.ok)}`);
const mix = out.map((x) => (x.asked && x.p >= PICK_MIN ? x.ok : ours.get(x.id).ok));
console.log(`the agent's rule (d1 on ${n((x) => x.asked)} of them, our model below ${PICK_MIN} and on the rest): right ${mix.filter(Boolean).length}/48; errors ${JSON.stringify(out.filter((x) => x.err).map((x) => x.err).slice(0, 3))}`);
process.exit(0);
