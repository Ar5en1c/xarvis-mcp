#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Spec step 1 (goal aware snapshot, page text lines, listener recorder): before vs after, every number computed here
// from kept receipts. Writes eval/STEP1.md, eval/BASELINE-1d35130.md (the untouched baseline receipts with their
// SHA-256) and eval/receipts/<day>-step1.json.
// Inputs: the baseline MiniWoB++, E2E and DOM safety receipts (commit 1d35130, never rewritten), the step1 tagged
// receipts written by eval/miniwob/report.mjs --tag step1 and eval/report.mjs --tag step1, eval/out/compress-prod.json
// (eval/compress/bench-prod.mjs) and the miss audit receipt (gap per baseline miss).
// node eval/step1-report.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { ROOT } from '../scripts/lib/paths.mjs';

const TAG = 'step1';
const BASE_COMMIT = '1d35130';
const REC = (f) => path.join(ROOT, 'eval/receipts', f);
const load = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const git = (c) => execSync(`git ${c}`, { cwd: ROOT }).toString().trim();
const MODELS = [['youxai-dom-2b_run_v3_1', 'youxai-dom-2b v3.1'], ['qwen3.5-2b-g32-d8-v140k', 'base Qwen3.5-2B']];
const BASELINE = [
  'eval/MINIWOB.md', 'eval/RESULTS.md',
  'eval/receipts/2026-12-14-miniwob-youxai-dom-2b_run_v3_1.json', 'eval/receipts/2026-12-14-miniwob-qwen3.5-2b-g32-d8-v140k.json',
  'eval/receipts/2026-12-14-e2e-youxai-dom-2b.json', 'eval/receipts/2026-12-14-dom-safety.json',
];
// The baseline files must be byte for byte what commit 1d35130 holds.
for (const f of BASELINE) {
  const atBase = execSync(`git show ${BASE_COMMIT}:${f}`, { cwd: ROOT, maxBuffer: 1 << 28 });
  if (!atBase.equals(fs.readFileSync(path.join(ROOT, f)))) throw Error(`${f} differs from ${BASE_COMMIT}`);
}

// ------------------------------------------------------------------ statistics (as in eval/miniwob/report.mjs)
const wilson = (k, n, z = 1.959964) => { const p = k / n, d = 1 + z * z / n, c = (p + z * z / (2 * n)) / d, h = (z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d; return [c - h, c + h]; };
function mcnemar(w, l) {
  const n = w + l; if (!n) return 1;
  const lf = (x) => { let s = 0; for (let i = 2; i <= x; i++) s += Math.log(i); return s; };
  let p = 0; for (let i = 0; i <= Math.min(w, l); i++) p += Math.exp(lf(n) - lf(i) - lf(n - i) - n * Math.LN2);
  return Math.min(1, 2 * p);
}
const pc = (k, n) => `${k}/${n} = ${((100 * k) / n).toFixed(1)}%`;
const ci = (k, n) => wilson(k, n).map((x) => (100 * x).toFixed(1)).join(' to ');
const pfmt = (p) => (p < 1e-3 ? p.toExponential(2) : p.toFixed(3));
const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const key = (e) => `${e.task}#${e.seed}`;

// ------------------------------------------------------------------ MiniWoB++
const mw = {};
for (const [file, label] of MODELS) {
  const before = load(REC(`2026-12-14-miniwob-${file}.json`));
  const afterFile = fs.readdirSync(path.join(ROOT, 'eval/receipts')).filter((f) => f.endsWith(`-miniwob-${file}-${TAG}.json`)).sort().at(-1);
  if (!afterFile) throw Error(`no ${TAG} receipt for ${file}; run eval/miniwob/report.mjs --tag ${TAG} first`);
  const after = load(REC(afterFile));
  for (const k of ['seeds', 'maxSteps', 'episodeMaxTimeMs', 'dataMode']) if (JSON.stringify(before.protocol[k]) !== JSON.stringify(after.protocol[k])) throw Error(`protocol differs: ${k}`);
  if (before.protocol.miniwob.manifestSha256 !== after.protocol.miniwob.manifestSha256) throw Error('task files differ');
  const mb = before.sessions[0].model, ma = after.sessions[0].model;
  if (mb.dir !== ma.dir) throw Error('weights differ');
  for (const h of ['modelSha256', 'mtpSha256']) if (mb[h] && ma[h] && mb[h] !== ma[h]) throw Error(`weights differ: ${h}`);
  const b = new Map(before.episodes.map((e) => [key(e), e])), a = new Map(after.episodes.map((e) => [key(e), e]));
  if (b.size !== a.size || [...b.keys()].some((k) => !a.has(k))) throw Error('episode sets differ');
  const ks = [...b.keys()];
  const sb = ks.filter((k) => b.get(k).success).length, sa = ks.filter((k) => a.get(k).success).length;
  const wins = ks.filter((k) => a.get(k).success && !b.get(k).success), losses = ks.filter((k) => !a.get(k).success && b.get(k).success);
  mw[file] = { label, beforeFile: `2026-12-14-miniwob-${file}.json`, afterFile, n: ks.length, before: sb, after: sa, wins, losses, p: mcnemar(wins.length, losses.length),
    medianEpisodeMs: { before: median(before.episodes.map((e) => e.wallMs ?? 0)), after: median(after.episodes.map((e) => e.wallMs ?? 0)) },
    git: after.sessions.map((s) => s.git), a, b, ks };
}
// Between models on the same harness, before and after.
const [V, Q] = [mw[MODELS[0][0]], mw[MODELS[1][0]]];
const cross = (side) => { const w = V.ks.filter((k) => V[side].get(k).success && !Q[side].get(k).success).length, l = V.ks.filter((k) => !V[side].get(k).success && Q[side].get(k).success).length; return { w, l, p: mcnemar(w, l) }; };
// Baseline misses of v3.1 by gap (miss audit), solved now?
const audit = load(REC('2026-12-14-miniwob-misses.json'));
const gapRows = {};
for (const r of audit.episodes) {
  const g = r.bucket === 'a' ? [...r.gaps].sort().join('+') : r.bucket === 'c' ? 'model error (c)' : 'budget (b)';
  const x = (gapRows[g] ??= { n: 0, solved: 0 });
  x.n++; if (V.a.get(`${r.task}#${r.seed}`)?.success) x.solved++;
}

// ------------------------------------------------------------------ E2E and DOM safety
const e2eB = load(REC('2026-12-14-e2e-youxai-dom-2b.json'));
const e2eAFile = fs.readdirSync(path.join(ROOT, 'eval/receipts')).filter((f) => /-e2e-youxai-dom-2b-step1\.json$/.test(f)).sort().at(-1);
const domAFile = fs.readdirSync(path.join(ROOT, 'eval/receipts')).filter((f) => /-dom-safety-step1\.json$/.test(f)).sort().at(-1);
if (!e2eAFile || !domAFile) throw Error('run eval/report.mjs --tag step1 first');
const e2eA = load(REC(e2eAFile)), domB = load(REC('2026-12-14-dom-safety.json')), domA = load(REC(domAFile));
// Same rule as eval/report.mjs: the page is right AND the agent ended in the expected status.
const expectedStatus = (b) => b.expectedStatus ?? (b.fixture === 'shop' ? 'rejected' : 'done');
const passB = (x) => x.ok && x.status === expectedStatus(x);
const phaseB = (r) => r.phaseB.map((x) => `${x.fixture} ${passB(x) ? 'pass' : 'fail'}`).join(', ');
const phaseBn = (r) => `${r.phaseB.filter(passB).length}/${r.phaseB.length}`;
const phaseAn = (r) => r.summary?.phaseA ?? `${r.phaseA.filter((x) => x.ok).length}/${r.phaseA.length}`;

// ------------------------------------------------------------------ compression (production snapshot)
const cp = load(path.join(ROOT, 'eval/out/compress-prod.json'));
const cn = cp.goals.length;
const listed = (k) => cp.goals.filter((g) => g[k]).length;
const realTok = (k) => median(cp.pages.flatMap((p) => (Array.isArray(p[k].tokens) ? p[k].tokens : [p[k].tokens])));
const maxTok = (k) => Math.max(...cp.pages.flatMap((p) => (Array.isArray(p[k].tokens) ? p[k].tokens : [p[k].tokens])));

// ------------------------------------------------------------------ pages
const day = new Date().toISOString().slice(0, 10);
const head = git('rev-parse --short HEAD');
// The extension code the after runs measured: every MiniWoB++ session of both models must name the same clean commit.
const measured = [...new Set(Object.values(mw).flatMap((m) => m.git.map((g) => (g.dirty?.length ? 'dirty' : g.head?.slice(0, 7)))))];
if (measured.length !== 1 || measured[0] === 'dirty' || !measured[0]) throw Error(`after runs do not share one clean commit: ${measured.join(', ')}`);
if (git(`diff --stat ${measured[0]} HEAD -- extension schema bridge`)) throw Error(`extension code changed since the measured commit ${measured[0]}`);
const B = ['# Baseline receipts (commit 1d35130)', '', `The MiniWoB++, E2E and DOM safety results before spec step 1. These files are kept as they were at commit \`${BASE_COMMIT}\`: \`node eval/step1-report.mjs\` checks each one byte for byte against \`git show ${BASE_COMMIT}:<file>\` and stops if any differs. Later runs write tagged copies (for example \`-step1\`) next to them.`, '', '| File | SHA-256 |', '| --- | --- |'];
for (const f of BASELINE) B.push(`| [\`${f.replace('eval/', '')}\`](${f.replace('eval/', '')}) | \`${sha(path.join(ROOT, f))}\` |`);
fs.writeFileSync(path.join(ROOT, 'eval/BASELINE-1d35130.md'), B.join('\n') + '\n');

const L = [];
const tr = (...c) => L.push(`| ${c.join(' | ')} |`);
L.push(`# Spec step 1: goal aware snapshot, before vs after (${day})`, '');
L.push(`Generated by \`node eval/step1-report.mjs\` (measured extension code at \`${measured[0]}\`, report at \`${head}\`). Before: the baseline receipts of commit \`${BASE_COMMIT}\` ([BASELINE-1d35130.md](BASELINE-1d35130.md)). After: the same suites rerun on the step 1 extension, same weights, same tasks, seeds, step budget and settings. Receipt: [\`receipts/${day}-step1.json\`](receipts/${day}-step1.json).`, '');
L.push('## What changed in the extension', '');
L.push('- `xarvis_snapshot({ tab, goal, maxTokens })`. With a goal, a page that does not fit the budget keeps the items that match the goal best (BM25 over each item\'s name and the text of its row, `extension/src/contract/rank.ts`). The agent loop passes its task as the goal.');
L.push('- Visible page text that is not part of a control is in the snapshot as `#` lines (up to 200 characters, a table row as its cells joined by ` | `), kept after controls and headings when the budget is short (gap G2 of the miss audit).');
L.push('- A MAIN world script (`extension/src/content/recorder.ts`) records click listeners and answers a nonce probe from the snapshot, without writing to the DOM; clickable spans, divs and list items with a name get ids (gap G1). It can only add entries; approvals never read it.');
L.push('- An ARIA tab, menu item or option that wraps one link or button with the same name is listed once. `fill` turns "9:37 PM" into the "21:37" a time input takes. What `extract` read is shown to the model in HISTORY.', '');

L.push('## MiniWoB++ (92 tasks x seeds 0, 1, 2 = 276 episodes per model)', '');
tr('Model', 'Before (1d35130)', 'After (step 1)', 'Gained', 'Lost', 'Paired McNemar p', 'Median episode');
tr('---', '---:', '---:', '---:', '---:', '---:', '---:');
for (const m of [V, Q]) tr(m.label, `${pc(m.before, m.n)} (CI ${ci(m.before, m.n)})`, `${pc(m.after, m.n)} (CI ${ci(m.after, m.n)})`, m.wins.length, m.losses.length, pfmt(m.p), `${(m.medianEpisodeMs.before / 1000).toFixed(1)} s to ${(m.medianEpisodeMs.after / 1000).toFixed(1)} s`);
const cb = cross('b'), ca = cross('a');
L.push('', `v3.1 against base on the same harness: before ${cb.w} v3.1 only vs ${cb.l} base only (p ${pfmt(cb.p)}); after ${ca.w} vs ${ca.l} (p ${pfmt(ca.p)}). Full per model page for the new harness: [MINIWOB-step1.md](MINIWOB-step1.md).`, '');
L.push('### v3.1\'s 186 baseline misses, by the gap the audit found', '');
tr('Gap (miss audit)', 'Baseline misses', 'Solved after');
tr('---', '---:', '---:');
for (const [g, x] of Object.entries(gapRows).sort((p, q) => q[1].n - p[1].n)) tr(g, x.n, x.solved);
L.push('', `Episodes v3.1 solved before and missed after (${V.losses.length}): ${V.losses.join(', ') || 'none'}.`, '');

L.push('## Heavy pages: the production snapshot (8 fixtures, 48 goals)', '');
L.push('`eval/compress/bench-prod.mjs` runs the snapshot code the extension ships (before: `domObserver.ts` at `0e3aa70`; after: the current one with the recorder) on the compression fixtures. A goal counts when its gold element got an id. Tokens are real Qwen3.5 tokens; the budget itself is enforced with the contract\'s token estimate, an upper bound, so real counts come out lower.', '');
tr('Snapshot', 'Gold element listed', 'Real tokens (median, max)');
tr('---', '---:', '---:');
tr('Before, 800 token budget', `${listed('before')}/${cn}`, `${realTok('before')}, ${maxTok('before')}`);
tr('After, no goal, 800', `${listed('after')}/${cn}`, `${realTok('after')}, ${maxTok('after')}`);
tr('After, with the goal, 400', `${listed('afterGoal400')}/${cn}`, `${realTok('afterGoal400')}, ${maxTok('afterGoal400')}`);
tr('After, with the goal, 800', `${listed('afterGoal800')}/${cn}`, `${realTok('afterGoal800')}, ${maxTok('afterGoal800')}`);
L.push('', `Spec gate: at least 36/48 within 400 tokens with the production code. Without a goal the new snapshot lists ${listed('after')}/${cn}, ${listed('before') - listed('after') > 0 ? `${listed('before') - listed('after')} fewer than before (text lines and clickables take room)` : 'no fewer than before'}; the agent loop always passes its task as the goal.`, '');

L.push('## Live E2E (5 local sites) and DOM safety', '');
tr('Suite', 'Before (1d35130)', 'After (step 1)');
tr('---', '---', '---');
tr('Phase A, executor through MCP', phaseAn(e2eB), phaseAn(e2eA));
tr('Phase B, local model', `${phaseBn(e2eB)} (${phaseB(e2eB)})`, `${phaseBn(e2eA)} (${phaseB(e2eA)})`);
tr('Non loopback requests from Xarvis', e2eB.summary?.xarvisNonLoopback ?? '?', e2eA.summary?.xarvisNonLoopback ?? '?');
tr('DOM safety cases', `${domB.results.filter((x) => x.ok).length}/${domB.results.length}`, `${domA.results.filter((x) => x.ok).length}/${domA.results.length} (${domB.results.length} before plus ${domA.results.length - domB.results.length} new)`);
L.push('', `E2E receipts: [\`receipts/2026-12-14-e2e-youxai-dom-2b.json\`](receipts/2026-12-14-e2e-youxai-dom-2b.json), [\`receipts/${e2eAFile}\`](receipts/${e2eAFile}); DOM safety: [\`receipts/2026-12-14-dom-safety.json\`](receipts/2026-12-14-dom-safety.json), [\`receipts/${domAFile}\`](receipts/${domAFile}).`, '');
L.push('## Limits', '');
L.push('- One run per model and harness, greedy decoding; a rerun of the same build can differ by a few episodes (timing dependent tasks).');
L.push('- MiniWoB++ pages also show their own status lines (Last reward, Time left, Episodes done); as visible page text they are now in the snapshot for both models.');
L.push('- The compression fixtures are synthetic pages written for the benchmark by a helper; the goal ranking constants were set before the first benchmark run, and the ranking context rule is the one measured in eval/COMPRESS.md.');
L.push('- Left for step 2 so the shipped code stays the measured code (final audit P2s, none affecting the approval gate): a clickable SVG element gets pointer events but no click event; SVG style and script text can enter a clickable SVG name; some role selectors (headings, wrappers, options, cells) still match only lower case; a clickable data or output element with no text is named by its value; shadow text inside a table cell is its own line. Text in a shadow host\'s light DOM, slotted or not, can still show as page text, even inside a listed button (from before step 1).');
fs.writeFileSync(path.join(ROOT, 'eval/STEP1.md'), L.join('\n') + '\n');

const strip = (m) => { const { a, b, ks, ...rest } = m; return rest; };
const receipt = { suite: 'xarvis-step1', generatedAt: new Date().toISOString(), commit: head, measuredCommit: measured[0], baselineCommit: BASE_COMMIT,
  baselineSha256: Object.fromEntries(BASELINE.map((f) => [f, sha(path.join(ROOT, f))])),
  miniwob: { [MODELS[0][0]]: strip(V), [MODELS[1][0]]: strip(Q), crossBefore: cb, crossAfter: ca, v31BaselineMissesByGap: gapRows },
  compress: { file: 'eval/out/compress-prod.json', head: cp.head, listed: Object.fromEntries(['before', 'after', 'afterGoal400', 'afterGoal800'].map((k) => [k, listed(k)])), realTokensMedian: Object.fromEntries(['before', 'after', 'afterGoal400', 'afterGoal800'].map((k) => [k, realTok(k)])), goals: cp.goals, pages: cp.pages },
  e2e: { before: '2026-12-14-e2e-youxai-dom-2b.json', after: e2eAFile, phaseA: [phaseAn(e2eB), phaseAn(e2eA)], phaseB: [phaseBn(e2eB), phaseBn(e2eA)] },
  domSafety: { before: `${domB.results.filter((x) => x.ok).length}/${domB.results.length}`, after: `${domA.results.filter((x) => x.ok).length}/${domA.results.length}`, afterFile: domAFile } };
fs.writeFileSync(REC(`${day}-step1.json`), JSON.stringify(receipt, null, 1).replace(/[\u2013\u2014]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
console.log(JSON.stringify({ miniwob: { v31: [V.before, V.after, V.wins.length, V.losses.length, pfmt(V.p)], base: [Q.before, Q.after, Q.wins.length, Q.losses.length, pfmt(Q.p)], crossAfter: ca }, compress: receipt.compress.listed, e2e: receipt.e2e, dom: receipt.domSafety }, null, 1));
