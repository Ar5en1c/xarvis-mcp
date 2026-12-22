// SPDX-License-Identifier: Apache-2.0
// What the live agent as a whole would do on the 48 commands: code first (a named element, a named destructive one), then a model. Reads the saved runs, runs no model.
import fs from 'node:fs'; import path from 'node:path'; import { ROOT } from '../../scripts/lib/paths.mjs';
import { reflexOf, gatedElement } from '../../extension/src/live/intent.ts';
const O = path.join(ROOT, 'eval/out'), R = (f) => (fs.existsSync(path.join(O, f)) ? JSON.parse(fs.readFileSync(path.join(O, f), 'utf8')) : null);
const G = R('bakeoff-cands.json'), code = new Map();
for (const g of G) { const r = reflexOf(g.goal, g.index), d = r?.kind === 'click' ? r.target : gatedElement(g.goal, g.index)?.id; if (d) code.set(g.id, g.right.includes(d)); else if (r) code.set(g.id, false); }
console.log(`code alone: acts on ${code.size}, right ${[...code.values()].filter(Boolean).length}; wrong: ${[...code].filter(([, v]) => !v).map(([k]) => k).join(' ') || 'none'}`);
const arms = { ours: [...(R('bakeoff-ours0.json')?.results ?? []), ...(R('bakeoff-ours1.json')?.results ?? [])] };
for (const f of fs.readdirSync(O).filter((x) => /^bakeoff-(swooplet|lfm3omni|d1)[^/]*-(text|voice)\.json$/.test(x))) arms[f.slice(8, -5)] = R(f).results;
for (const [n, r] of Object.entries(arms)) { if (r.length !== 48) continue; const hit = (x) => (code.has(x.id) ? code.get(x.id) : x.ok); const by = (t) => `${r.filter((x) => x.type === t && hit(x)).length}/16`; console.log(`${n.padEnd(16)} model alone ${r.filter((x) => x.ok).length}/48, with code first ${r.filter(hit).length}/48 (named ${by('literal')}, paraphrase ${by('paraphrase')}, which row ${by('context')})`); }
