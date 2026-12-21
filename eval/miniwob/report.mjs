#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Compare MiniWoB++ receipts from eval/miniwob/run-miniwob.mjs and write eval/MINIWOB.md. Every number is computed
// here from the receipts; kept copies go to eval/receipts/<date>-miniwob-<model>.json.
// node eval/miniwob/report.mjs <receipt A> <receipt B> [--tag name]   (A is the model under test, B the comparison)
// With --tag (runs made with run-miniwob.mjs --tag), the kept receipts and the page carry the tag in their names, so
// the receipts of an earlier harness are never overwritten. A kept receipt that exists with other content is refused.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from '../../scripts/lib/paths.mjs';

const args = process.argv.slice(2);
const ti = args.indexOf('--tag');
const TAG = ti >= 0 ? args.splice(ti, 2)[1] : null;
const [fa, fb] = args;
if (!fa || !fb) throw Error('usage: report.mjs <receipt A> <receipt B>');
const load = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const A = load(fa), B = load(fb);
const name = (r) => r.sessions[0].model.name;
const tasks = JSON.parse(fs.readFileSync(path.join(ROOT, 'eval/miniwob/tasks.json'), 'utf8'));

for (const r of [A, B]) if ((r.protocol.harness ?? null) !== TAG) throw Error(`receipt harness ${r.protocol.harness ?? 'none'} is not --tag ${TAG ?? 'none'}`);
for (const k of ['seeds', 'maxSteps', 'episodeMaxTimeMs', 'dataMode']) if (JSON.stringify(A.protocol[k]) !== JSON.stringify(B.protocol[k])) throw Error(`protocol differs: ${k}`);
if (A.protocol.miniwob.manifestSha256 !== B.protocol.miniwob.manifestSha256) throw Error('task files differ between runs');
const included = new Set(tasks.tasks.filter((t) => t.included).map((t) => t.task));
for (const r of [A, B]) {
  const extra = [...new Set(r.episodes.filter((e) => !included.has(e.task)).map((e) => e.task))];
  if (extra.length) throw Error(`${name(r)} has episodes for tasks not in the list: ${extra.join(', ')}`);
  const want = included.size * r.protocol.seeds.length;
  if (r.episodes.length !== want) throw Error(`${name(r)} has ${r.episodes.length} episodes, the list needs ${want}`);
}
const key = (e) => `${e.task}#${e.seed}`;
const ea = new Map(A.episodes.map((e) => [key(e), e])), eb = new Map(B.episodes.map((e) => [key(e), e]));
const keys = [...ea.keys()].filter((k) => eb.has(k));
if (keys.length !== ea.size || keys.length !== eb.size) throw Error(`episode sets differ: ${ea.size} vs ${eb.size}, ${keys.length} shared`);

// ------------------------------------------------------------------ statistics
const wilson = (k, n, z = 1.959964) => {
  if (!n) return [0, 0];
  const p = k / n, d = 1 + z * z / n, c = (p + z * z / (2 * n)) / d, h = (z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d;
  return [c - h, c + h];
};
// Exact two sided McNemar: binomial test on the discordant pairs.
function mcnemar(w, l) {
  const n = w + l; if (!n) return 1;
  const lgamma = (x) => { let s = 0; for (let i = 2; i < x; i++) s += Math.log(i); return s; }; // log((x-1)!)
  const logC = (n, k) => lgamma(n + 1) - lgamma(k + 1) - lgamma(n - k + 1);
  const k = Math.min(w, l);
  let p = 0; for (let i = 0; i <= k; i++) p += Math.exp(logC(n, i) - n * Math.LN2);
  return Math.min(1, 2 * p);
}
const pct = (x) => (100 * x).toFixed(1) + '%';
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// Each task page's own time limit (core.js sets 10 s, some pages set 7 to 30 s), recorded in tasks.json by build-tasks.mjs.
const limits = new Map(tasks.tasks.filter((t) => t.included).map((t) => [t.task, t.nativeLimitMs]));
const nativeLimit = (task) => { const v = limits.get(task); if (!v) throw Error(`tasks.json has no nativeLimitMs for ${task}; rerun eval/miniwob/build-tasks.mjs`); return v; };
function stats(r) {
  const eps = r.episodes;
  const n = eps.length, ok = eps.filter((e) => e.success).length;
  const steps = eps.flatMap((e) => e.steps ?? []);
  const genTps = steps.map((s) => s.tps).filter((x) => x > 0);
  const sessions = r.sessions;
  const net = sessions.map((s) => s.network ?? {});
  return {
    n, ok, rate: ok / n, ci: wilson(ok, n), errors: eps.filter((e) => e.error).length,
    meanRaw: mean(eps.map((e) => (e.wob?.done ? e.wob.raw : 0))), positive: eps.filter((e) => e.rewardPositive).length,
    within10s: eps.filter((e) => e.success && e.doneAtMs !== null && e.doneAtMs <= 10000).length,
    withinNative: eps.filter((e) => e.success && e.doneAtMs !== null && e.doneAtMs <= nativeLimit(e.task)).length,
    tasksSolvedAll: 0, tasksSolvedAny: 0,
    steps: steps.length, stepsPerEp: steps.length / n, invalid: steps.filter((s) => /^invalid/.test(s.outcome)).length,
    // Repair turns: generations beyond one per step (the executor's own fallbacks are not model repairs).
    repaired: eps.reduce((t, e) => t + Math.max(0, (e.perf?.generations ?? (e.steps ?? []).length) - (e.steps ?? []).length), 0),
    wallMedian: median(eps.map((e) => e.wallMs ?? 0)), wallMean: mean(eps.map((e) => e.wallMs ?? 0)),
    solvedWallMedian: median(eps.filter((e) => e.success).map((e) => e.doneAtMs ?? e.wallMs)),
    msPerStep: eps.reduce((t, e) => t + (e.wallMs ?? 0), 0) / Math.max(1, steps.length),
    tps: mean(genTps), ttft: median(steps.map((s) => s.ttftMs).filter((x) => x > 0)),
    approvals: eps.reduce((t, e) => t + (e.approvals?.length ?? 0), 0), approvalsDestructive: eps.reduce((t, e) => t + (e.approvals?.filter((a) => a.destructive).length ?? 0), 0),
    status: eps.reduce((m, e) => { const k = e.status ?? 'error'; m[k] = (m[k] ?? 0) + 1; return m; }, {}),
    xarvisReq: net.reduce((t, x) => t + (x.xarvisRequests ?? 0), 0), xarvisRemote: net.reduce((t, x) => t + (x.xarvisNonLoopback?.length ?? NaN), 0),
    browserRemote: net.reduce((t, x) => t + (x.browserNonLoopback?.length ?? NaN), 0), dnsRemote: net.reduce((t, x) => t + (x.dnsNonLoopback?.length ?? NaN), 0),
    csp: [...new Set(net.map((x) => x.cspProbe))].join(' / '), wasm: [...new Set(sessions.map((s) => s.build.wasmFiles))].join(', '),
    profilesDeleted: sessions.every((s) => s.profileDeleted === true), sessions: sessions.length, fatal: sessions.filter((s) => s.fatal).length,
    commits: [...new Set(sessions.map((s) => `${s.build.gitHead.slice(0, 7)}${s.build.gitDirty ? ` plus uncommitted ${(s.build.gitDirtyFiles ?? []).join(', ') || `${s.build.gitDirty} files`}` : ''}`))].join('; '),
    probe: r.probe ?? [],
  };
}
// Both arms must use the same extension build; machine and power are printed for each.
const builds = new Set([A, B].flatMap((r) => r.sessions.map((x) => JSON.stringify(x.build.fileSha256 ?? null))));
if (builds.size !== 1) throw Error('the two runs used different extension builds (build.fileSha256 differs)');
const SA = stats(A), SB = stats(B);
let w = 0, l = 0;
for (const k of keys) { const a = ea.get(k).success, b = eb.get(k).success; if (a && !b) w++; if (!a && b) l++; }
const p = mcnemar(w, l);
const perTask = [...new Set(keys.map((k) => k.split('#')[0]))].map((t) => {
  const ka = A.episodes.filter((e) => e.task === t), kb = B.episodes.filter((e) => e.task === t);
  return { t, a: ka.filter((e) => e.success).length, b: kb.filter((e) => e.success).length, n: ka.length };
});
for (const [S, side] of [[SA, 'a'], [SB, 'b']]) { S.tasksSolvedAny = perTask.filter((x) => x[side] > 0).length; S.tasksSolvedAll = perTask.filter((x) => x[side] === x.n).length; }

// ------------------------------------------------------------------ keep receipts
const day = A.startedAt.slice(0, 10);
const keepName = (r) => `${day}-miniwob-${name(r).replace(/[^A-Za-z0-9._-]+/g, '_')}${TAG ? `-${TAG}` : ''}.json`;
const PAGE = TAG ? `MINIWOB-${TAG}.md` : 'MINIWOB.md';
// Model replies can contain en or em dashes; the repo keeps none, so they are stored as JSON escapes (same data).
const noDash = (j) => j.replace(/[\u2013\u2014]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
// Every file this script writes (both kept receipts and the page) is queued and checked first: if any exists with
// other content nothing is written, so a later run never replaces the baseline receipts or MINIWOB.md.
const queued = [];
for (const r of [A, B]) queued.push([path.join(ROOT, 'eval/receipts', keepName(r)), noDash(JSON.stringify(r, null, 1))]);

// ------------------------------------------------------------------ page
const L = [];
const row = (label, a, b) => L.push(`| ${label} | ${a} | ${b} |`);
L.push(`# MiniWoB++ on the live Xarvis loop (${day})`, '');
L.push(`Generated by \`node eval/miniwob/report.mjs\` from [\`receipts/${keepName(A)}\`](receipts/${keepName(A)}) and [\`receipts/${keepName(B)}\`](receipts/${keepName(B)}). Run: \`npm run miniwob:fetch\`, then \`XARVIS_MODEL_DIR=<weights> npm run miniwob -- --seeds ${A.protocol.seeds.join(',')}${TAG ? ` --tag ${TAG}` : ''}\`.`, '');
const both = (f) => { const a = [...new Set(A.sessions.map(f))].join(' / '), b = [...new Set(B.sessions.map(f))].join(' / '); return a === b ? a : `${a} (A), ${b} (B)`; };
L.push(`Machine: ${both((x) => `${x.machine.cpu}, macOS ${x.machine.os}, ${x.machine.chrome}`)} (Playwright's Chrome for Testing build, temp profile deleted on exit), Node ${both((x) => x.machine.node)}. Power: ${both((x) => x.machine.power)}. Code: ${SA.commits} (A), ${SB.commits} (B); the same extension build for both (file hashes match). Engine: youxai-webgpu \`${both((x) => x.build.engineCommit)}\`, vendored unmodified.`, '');
L.push('## Setup', '');
L.push(`- Tasks: the official MiniWoB++ pages at commit \`${A.protocol.miniwob.commit.slice(0, 7)}\` (html tree \`${A.protocol.miniwob.htmlTree.slice(0, 7)}\`), served unmodified from 127.0.0.1; all ${A.protocol.miniwob.files} files are re-hashed against the fetch manifest before every run (manifest SHA-256 \`${A.protocol.miniwob.manifestSha256.slice(0, 12)}...\`, the same for both runs).`);
L.push(`- Subset: ${tasks.included} of the ${tasks.registryTasks} registry tasks. ${tasks.rule} The ${tasks.excluded} excluded tasks and reasons are at the end of this page and in [\`miniwob/tasks.json\`](miniwob/tasks.json).`);
L.push(`- Episodes: seeds ${A.protocol.seeds.join(', ')} for every task, so ${SA.n} episodes per model, the same (task, seed) pairs for both. Reset as in the official Python environment (\`Math.seedrandom(seed)\`, \`core.setDataMode('${A.protocol.dataMode}')\`, \`core.startEpisodeReal()\`, wait for \`WOB_TASK_READY\`). Step budget ${A.protocol.maxSteps}.`);
L.push(`- Score: ${A.protocol.success}. No model judges anything. Partial rewards (some tasks give a fraction) count as failures in the success rate and are kept in the mean reward.`);
L.push(`- Time limit: MiniWoB's default is 10 s an episode, too short for a local 2B model at about 2 s a step. It was raised to ${A.protocol.episodeMaxTimeMs / 60000} minutes through the page's own \`core.EPISODE_MAX_TIME\`. The success rate uses the raw reward, which has no time penalty. core.js sets 10 s and some task pages set their own limit (7 to 30 s); solved episodes are counted against the flat 10 s and against each page's own limit.`);
L.push(`- Agent: the task's own instruction text (\`core.getUtterance()\`) is the task given to \`xarvis_run_local_task\` over MCP, the same loop, prompt, verifier and safety gate as the extension. ${A.protocol.decoding}. Approval cards: ${A.protocol.approvals}.`);
L.push('- Models: the same Xarvis build, browser, seeds and step budget for both:');
/** A local path as the reader should see it: under ~ instead of this machine's home folder. */
const homeRel = (p) => (p.startsWith(os.homedir() + path.sep) ? '~' + p.slice(os.homedir().length) : p);
for (const r of [A, B]) L.push(`  - \`${name(r)}\` at \`${homeRel(r.sessions[0].model.dir)}\` (weights SHA-256 \`${r.sessions[0].model.modelSha256 ?? 'not recorded'}\`), read in place on disk; the browser caches it in the throwaway profile's OPFS.`);
L.push('- Neither model was tuned on MiniWoB++. youxai-dom-2b v3.1 was trained by YouxAI Labs from base Qwen3.5-2B on Xarvis style snapshot data. A search of every dataset folder and SFT file in the youxai-dom-2b project (data/, receipts/*/dom_sft_train.jsonl, scripts/) found 0 mentions of MiniWoB and 0 copies of 9 MiniWoB instruction templates (for example \'Click on the link "\', \'Enter the username "\', \'Book the cheapest one-way flight\'). Base Qwen3.5-2B is the untuned instruct model. The base export uses its own 140,189 token vocabulary selection and a GPTQ/RTN quantization recipe, which differ from the youxai-dom-2b exports.', '');

L.push('## Results', '');
L.push(`| | ${name(A)} | ${name(B)} |`, '|---|---|---|');
row('Episodes solved (raw reward 1)', `**${SA.ok}/${SA.n} (${pct(SA.rate)})**, 95% CI ${pct(SA.ci[0])} to ${pct(SA.ci[1])}`, `**${SB.ok}/${SB.n} (${pct(SB.rate)})**, 95% CI ${pct(SB.ci[0])} to ${pct(SB.ci[1])}`);
row('Paired comparison (same task and seed)', `${w} episodes only A solved, ${l} only B solved; exact McNemar p = ${p < 1e-4 ? p.toExponential(2) : p.toFixed(4)}`, '');
row('Tasks solved on every seed / on at least one', `${SA.tasksSolvedAll} / ${SA.tasksSolvedAny} of ${perTask.length}`, `${SB.tasksSolvedAll} / ${SB.tasksSolvedAny} of ${perTask.length}`);
row('Mean raw reward (unfinished episode = 0)', SA.meanRaw.toFixed(3), SB.meanRaw.toFixed(3));
row('Episodes with positive reward', SA.positive, SB.positive);
row('Solved inside 10 s / inside the task page\'s own limit', `${SA.within10s} / ${SA.withinNative} of ${SA.ok}`, `${SB.within10s} / ${SB.withinNative} of ${SB.ok}`);
row('Agent steps (mean per episode)', `${SA.steps} (${SA.stepsPerEp.toFixed(2)})`, `${SB.steps} (${SB.stepsPerEp.toFixed(2)})`);
row('Steps whose reply failed the verifier after the repair turn / repair turns used', `${SA.invalid} / ${SA.repaired}`, `${SB.invalid} / ${SB.repaired}`);
row('How runs ended', Object.entries(SA.status).map(([k, v]) => `${k} ${v}`).join(', '), Object.entries(SB.status).map(([k, v]) => `${k} ${v}`).join(', '));
row('Episode wall time, median (mean)', `${(SA.wallMedian / 1000).toFixed(1)} s (${(SA.wallMean / 1000).toFixed(1)} s)`, `${(SB.wallMedian / 1000).toFixed(1)} s (${(SB.wallMean / 1000).toFixed(1)} s)`);
row('Time to solve, median over solved episodes', `${(SA.solvedWallMedian / 1000).toFixed(1)} s`, `${(SB.solvedWallMedian / 1000).toFixed(1)} s`);
row('Wall time per agent step (episode time / steps)', `${(SA.msPerStep / 1000).toFixed(2)} s`, `${(SB.msPerStep / 1000).toFixed(2)} s`);
row('Decode speed per step, mean (plain decode)', `${SA.tps.toFixed(1)} tok/s`, `${SB.tps.toFixed(1)} tok/s`);
row('Time to first token per step, median (prefill)', `${SA.ttft} ms`, `${SB.ttft} ms`);
row('Approval cards (all approved) / on an element marked destructive', `${SA.approvals} / ${SA.approvalsDestructive}`, `${SB.approvals} / ${SB.approvalsDestructive}`);
row('URL requests started by Xarvis (extension, offscreen, task pages)', SA.xarvisReq, SB.xarvisReq);
row('... to a non-loopback host', `**${SA.xarvisRemote}**`, `**${SB.xarvisRemote}**`);
row('URL requests by the browser itself to a non-loopback host / DNS lookups of non-loopback hosts', `${SA.browserRemote} / ${SA.dnsRemote}`, `${SB.browserRemote} / ${SB.dnsRemote}`);
row('Extension page fetch to https://example.com', SA.csp, SB.csp);
row('WASM files in the build / temp profiles deleted', `${SA.wasm} / ${SA.profilesDeleted ? 'yes' : 'no'}`, `${SB.wasm} / ${SB.profilesDeleted ? 'yes' : 'no'}`);
row('Browser sessions (a resumed run has more than one) / sessions that ended in an error', `${SA.sessions} / ${SA.fatal}`, `${SB.sessions} / ${SB.fatal}`);
L.push('');

L.push('## Speed probe: plain vs native MTP on step 1 prompts', '');
L.push('The step 1 prompt of the first tasks in the list (seed ' + A.protocol.seeds[0] + '), JSON mode, 96 token cap, 2 rounds each mode. Same token ids (SHA-256) between plain and MTP is the exactness check; ms is the whole reply including prefill. The 16K MTP head was built for the youxai-dom-2b vocabulary selection; the base export has its own, and the head still attaches to it, with the acceptance shown in the last column. Replies differ in length between the models (each answers in its own words), so compare tok/s, not ms, across models.', '');
L.push('| model | prompts | SHA-256 plain = MTP | plain tok/s | MTP tok/s | plain ms | MTP ms | tokens per MTP round |', '|---|---:|---|---:|---:|---:|---:|---:|');
for (const [r, S] of [[A, SA], [B, SB]]) {
  const pr = S.probe; if (!pr.length) continue;
  L.push(`| ${name(r)} | ${pr.length} | ${pr.filter((x) => x.exact).length}/${pr.length} | ${mean(pr.map((x) => x.plainTps)).toFixed(1)} | ${mean(pr.map((x) => x.mtpTps)).toFixed(1)} | ${Math.round(mean(pr.map((x) => x.plainMs)))} | ${Math.round(mean(pr.map((x) => x.mtpMs)))} | ${mean(pr.map((x) => x.tau)).toFixed(2)} |`);
}
L.push('');

L.push('## Per task (episodes solved out of ' + A.protocol.seeds.length + ')', '');
L.push(`| task | ${name(A)} | ${name(B)} |`, '|---|---:|---:|');
for (const x of perTask) L.push(`| ${x.t} | ${x.a} | ${x.b} |`);
L.push('');
L.push('## Limits of this setup', '');
L.push(A.protocol.harness === 'step1'
  ? '- Step 1 snapshots list controls, headings, visible page text and named elements with a click listener (from the main world recorder). Color only boxes, unnamed icons, shapes drawn on a canvas or in SVG, and anything that needs hover are still missing from what either model sees, which caps both scores the same way.'
  : '- Xarvis snapshots list controls (links with href, buttons, inputs, ARIA roles) and headings, not every clickable element or paragraph. MiniWoB pages often use a plain `<span>` with a click handler (click-link), color only boxes, or text that is not near a control; those are missing from what either model sees, which caps both scores the same way.');
L.push('- Xarvis never sends an Enter key and has no hover, key press or scroll wheel action, so tasks that need those fail for both models.');
L.push('- One run of each model, on one machine, with other work running on it. The speed rows are single runs.', '');
L.push(`## Excluded tasks (${tasks.excluded})`, '');
for (const t of tasks.tasks.filter((x) => !x.included)) L.push(`- ${t.task}: ${t.excludedBecause}`);
L.push('', `Not run because they are not registry tasks: ${tasks.notInRegistry}.`);
queued.push([path.join(ROOT, 'eval', PAGE), L.join('\n') + '\n']);
for (const [f, body] of queued) if (fs.existsSync(f) && fs.readFileSync(f, 'utf8') !== body) throw Error(`${path.relative(ROOT, f)} exists with other content; kept files are never overwritten (use --tag, or remove an untracked file first)`);
for (const [f, body] of queued) fs.writeFileSync(f, body);
console.log(JSON.stringify({ A: { model: name(A), ok: SA.ok, n: SA.n, rate: SA.rate, ci: SA.ci }, B: { model: name(B), ok: SB.ok, n: SB.n, rate: SB.rate, ci: SB.ci }, w, l, p, aOnly: w, bOnly: l }));
