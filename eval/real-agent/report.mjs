#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Summary of a real agent run: node eval/real-agent/report.mjs [--in <dir>] [--receipt <file>] -> <dir>/summary.json and
// the tables on stdout. --xarvis <dir> takes the xarvis arm from another run (a rerun of that arm only) and writes the
// summary there. --receipt also writes the summary plus one row per session, and any session in <dir>_rerun.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../../scripts/lib/paths.mjs';
import { TASKS, APPROVE } from './tasks.mjs';

const i = process.argv.indexOf('--in');
const DIR = i >= 0 ? path.resolve(process.argv[i + 1]) : path.join(ROOT, 'eval/out/real_agent_48goals');
const x = process.argv.indexOf('--xarvis');
const XDIR = x >= 0 ? path.resolve(process.argv[x + 1]) : DIR;
const dirOf = (a) => path.join(a === 'xarvis' ? XDIR : DIR, a);
const ARMS = ['playwright', 'playwright-find', 'agent-browser', 'xarvis'].filter((a) => fs.existsSync(dirOf(a)));
const load = (a) => Object.fromEntries(fs.readdirSync(dirOf(a)).filter((f) => f.endsWith('.json')).map((f) => { const r = JSON.parse(fs.readFileSync(path.join(dirOf(a), f), 'utf8')); return [r.goal, r]; }));
const R = Object.fromEntries(ARMS.map((a) => [a, load(a)]));
const ids = TASKS.map((t) => t.id).filter((id) => ARMS.every((a) => R[a][id])); // goals every arm finished
const sum = (v) => v.reduce((a, b) => a + b, 0);
const med = (v) => { const s = [...v].sort((x, y) => x - y), n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };
const short = (n) => n.replace(/^mcp__\w+?__/, '');
// Same goals drawn for both arms (paired), 10,000 draws, fixed seed.
let seed = 48; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const ci = (a, b, f) => { const x = ids.map((id) => f(R[a][id])), y = ids.map((id) => f(R[b][id])), v = []; for (let k = 0; k < 10000; k++) { let p = 0, q = 0; for (let j = 0; j < x.length; j++) { const m = Math.floor(rnd() * x.length); p += x[m]; q += y[m]; } v.push(p / q); } v.sort((p, q) => p - q); return [v[250], v[9749]].map((n) => +n.toFixed(2)); };
const browserTokens = (r) => r.billed.total - r.requests * r.contextFirst; // billed on top of the first request's context, resent each time

const toGold = (r) => r.contextToGold ?? sum(r.perRequest.map((u) => u.input + u.cacheCreation + u.cacheRead)); // a miss counts whole

const S = { goals: ids.length, complete: ids.length === TASKS.length, arms: {}, ratios: {} };
for (const a of ARMS) {
  const rs = ids.map((id) => R[a][id]);
  const tools = {}, sessionsWith = {};
  for (const r of rs) { for (const c of r.calls) tools[short(c.name)] = (tools[short(c.name)] ?? 0) + 1; for (const n of new Set(r.calls.map((c) => short(c.name)))) sessionsWith[n] = (sessionsWith[n] ?? 0) + 1; }
  S.arms[a] = {
    gold: rs.filter((r) => r.grade.gold).length, done: rs.filter((r) => r.grade.done).length,
    goldByType: Object.fromEntries(['literal', 'paraphrase', 'context'].map((t) => [t, `${rs.filter((r) => r.type === t && r.grade.gold).length}/${rs.filter((r) => r.type === t).length}`])),
    billedTotal: sum(rs.map((r) => r.billed.total)), billedMedian: med(rs.map((r) => r.billed.total)),
    ...Object.fromEntries(['input', 'cacheCreation', 'cacheRead', 'output'].map((k) => [k, sum(rs.map((r) => r.billed[k]))])),
    costUsd: +sum(rs.map((r) => r.costUsd)).toFixed(4), costMedian: +med(rs.map((r) => r.costUsd)).toFixed(4),
    browserTokens: sum(rs.map(browserTokens)), contextAddedMedian: med(rs.map((r) => r.contextLast - r.contextFirst)), contextPeakMedian: med(rs.map((r) => r.contextPeak)), contextFirstMedian: med(rs.map((r) => r.contextFirst)),
    inputToGold: sum(rs.map(toGold)), requestsToGoldMedian: med(rs.map((r) => r.goldRequest ?? r.requests)), touchedAfterGold: rs.filter((r) => r.grade.touchedAfter.length).length,
    outputCheck: [sum(rs.map((r) => r.billed.output)), sum(rs.flatMap((r) => r.perRequest.map((u) => u.output)))], contextCheck: [sum(rs.map((r) => r.billed.total - r.billed.output)), sum(rs.flatMap((r) => r.perRequest.map((u) => u.input + u.cacheCreation + u.cacheRead)))],
    requestsTotal: sum(rs.map((r) => r.requests)), turnsMedian: med(rs.map((r) => r.turns)), turnsMax: Math.max(...rs.map((r) => r.turns)), over6Turns: rs.filter((r) => r.turns > 6).length, hitCap: rs.filter((r) => r.end !== 'success').map((r) => r.goal), timeouts: rs.filter((r) => r.timedOut).map((r) => r.goal),
    wallMedianS: +(med(rs.map((r) => r.wallMs)) / 1000).toFixed(1), tools, sessionsWith, toolErrors: sum(rs.map((r) => r.calls.filter((c) => c.isError || /"ok": false/.test(c.resultHead ?? '')).length)), denials: sum(rs.map((r) => r.denials.length)),
    missed: rs.filter((r) => !r.grade.gold).map((r) => r.goal), goldNotDone: rs.filter((r) => r.grade.gold && !r.grade.done).map((r) => ({ goal: r.goal, value: r.grade.value, wrong: r.grade.wrong })),
    models: [...new Set(rs.flatMap((r) => Object.keys(r.modelUsage ?? {})))],
    approvals: { accepted: rs.filter((r) => r.approvals.some((p) => p.answer === 'accept')).map((r) => r.goal), declined: rs.filter((r) => r.approvals.some((p) => p.answer === 'decline')).map((r) => r.goal) },
  };
}
for (const a of ARMS.filter((x) => x !== 'xarvis')) S.ratios[`${a} / xarvis`] = Object.fromEntries([['tokens', (r) => r.billed.total], ['cost', (r) => r.costUsd], ['browserTokens', browserTokens], ['toGold', toGold]].map(([k, f]) => [k, { ratio: +(sum(ids.map((id) => f(R[a][id]))) / sum(ids.map((id) => f(R.xarvis[id])))).toFixed(2), ci95: ci(a, 'xarvis', f) }]));
const g = S.ratios['playwright / xarvis'];
const equal = S.arms.xarvis.gold >= S.arms.playwright.gold - 2;
S.gate = { need: 3, tokens: g.tokens.ratio, cost: g.cost.ratio, equalSuccess: equal, pass: S.complete && g.tokens.ratio >= 3 && g.cost.ratio >= 3 && equal };
S.approvalGoals = Object.keys(APPROVE);
fs.writeFileSync(path.join(XDIR, 'summary.json'), JSON.stringify(S, null, 1));
const o = process.argv.indexOf('--receipt');
if (o >= 0) {
  const count = (r) => r.calls.reduce((t, c) => ({ ...t, [short(c.name)]: (t[short(c.name)] ?? 0) + 1 }), {});
  const row = (r) => ({ goal: r.goal, arm: r.arm, gold: r.grade.gold, done: r.grade.done, billed: r.billed, costUsd: +r.costUsd.toFixed(5), requests: r.requests, turns: r.turns, end: r.end, wallMs: r.wallMs, contextFirst: r.contextFirst, contextLast: r.contextLast, contextToGold: r.contextToGold, tools: count(r), approvals: r.approvals.map((p) => p.answer).filter(Boolean) });
  const again = `${XDIR}_rerun`, info = JSON.parse(fs.readFileSync(path.join(XDIR, 'run-info.json'), 'utf8'));
  const rerun = fs.existsSync(again) ? ARMS.filter((a) => fs.existsSync(path.join(again, a))).flatMap((a) => fs.readdirSync(path.join(again, a)).map((f) => row(JSON.parse(fs.readFileSync(path.join(again, a, f), 'utf8'))))) : [];
  // With --xarvis the other arms already have their receipt.
  const rows = ARMS.filter((a) => XDIR === DIR || a === 'xarvis').flatMap((a) => ids.map((id) => row(R[a][id])));
  fs.writeFileSync(process.argv[o + 1], `{"run":${JSON.stringify(info)},\n"summary":${JSON.stringify(S)},\n"rerun":${JSON.stringify(rerun)},\n"sessions":[\n${rows.map((r) => JSON.stringify(r)).join(',\n')}\n]}\n`);
}
console.log(JSON.stringify(S, null, 1));
