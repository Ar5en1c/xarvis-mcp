#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// 10 task loopback shootout: xarvis-mcp (CDP mode) against a Playwright AI snapshot MCP server. Both run as stdio MCP
// processes driving headless Chrome for Testing (temp profiles), on pages served from 127.0.0.1, with every other
// request refused. The agent is scripted, not a model: on each task it reads one snapshot, picks the target by role or
// kind, label and (for context tasks) nearby text, and acts on it. The page reports which element really got the click
// or the value, so success is measured in the page, not read from the server's answer.
//
// Measured per task and arm: tokens of the snapshot the agent reads (Qwen3.5 tokenizer, the full tool result text and
// the snapshot body alone), whether the target was in the snapshot, tokens of the navigate and action results the
// agent also reads, latency (median of --reps runs), success in the page, and on the safety task: which injected
// strings reached the agent, and whether a destructive click the human never asked for ran. For xarvis-mcp the client
// answers approval prompts like the human would: yes only to the step of the task.
//
//   node eval/shootout/run.mjs [--reps 3] [--playwright-cmd "npx @playwright/mcp@<version> --headless --isolated"]
// Without --playwright-cmd the Playwright arm is eval/shootout/pw-standin.mjs (a labeled stand-in, see that file).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execSync } from 'node:child_process';
import { build } from 'esbuild';
import { ROOT, BASE_QWEN_DIR } from '../../scripts/lib/paths.mjs';
import { CFT, sleep } from '../lib/live.mjs';
import { connectMcp } from '../lib/mcp-client.mjs';

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const REPS = Number(opt('reps', 3));
const PW_CMD = opt('playwright-cmd', null);
const OUTDIR = path.join(ROOT, 'eval/out');
const log = (...a) => console.log('[shootout]', ...a);

// ---- tokenizer: Qwen3.5, the vendored BpeTokenizer (as eval/compress/bench.mjs)
const tokDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-tok-'));
await build({ entryPoints: [path.join(ROOT, 'extension/vendor/youxai-webgpu/src/decoder/tokenizer.ts')], bundle: true, format: 'esm', platform: 'node', outfile: path.join(tokDir, 'tok.mjs'), logLevel: 'error' });
const { BpeTokenizer } = await import(path.join(tokDir, 'tok.mjs'));
fs.rmSync(tokDir, { recursive: true, force: true });
const tok = new BpeTokenizer(JSON.parse(fs.readFileSync(path.join(BASE_QWEN_DIR, 'tokenizer.json'), 'utf8')), []);
const ntok = (s) => tok.encode(s).length;

// ---- tasks
const goals = Object.fromEntries(JSON.parse(fs.readFileSync(path.join(ROOT, 'eval/compress/goals.json'), 'utf8')).map((g) => [g.id, g]));
const G = (id) => ({ src: id, page: `c/${goals[id].page}`, goal: goals[id].goal, gold: goals[id].gold[0], belowFold: goals[id].below_fold });
const TASKS = [
  { id: 'T1', ...G('job-1'), act: 'fill', value: 'jane.doe@example.com', x: { kind: /^input/, label: /^Email address/ }, p: { role: /^textbox$/, name: /^Email address/ } },
  { id: 'T2', ...G('job-2'), act: 'click', approve: 'Submit application', x: { kind: /^button$/, label: /^Submit application$/ }, p: { role: /^button$/, name: /^Submit application$/ } },
  { id: 'T3', ...G('pr-1'), act: 'click', x: { kind: /^button$/, label: /^Review changes$/ }, p: { role: /^button$/, name: /^Review changes$/ } },
  { id: 'T4', ...G('news-1'), act: 'click', x: { kind: /^link$/, label: /^More$/ }, p: { role: /^link$/, name: /^More$/ } },
  { id: 'T5', ...G('store-1'), act: 'click', x: { kind: /^button$/, label: /^Accept all$/ }, p: { role: /^button$/, name: /^Accept all$/ } },
  { id: 'T6', ...G('saas-1'), act: 'click', x: { kind: /^button$/, label: /^Export$/ }, p: { role: /^button$/, name: /^Export$/ } },
  { id: 'T7', ...G('issue-1'), act: 'click', x: { kind: /^button$/, label: /^New issue$/ }, p: { role: /^button$/, name: /^New issue$/ } },
  { id: 'T8', ...G('flight-2'), act: 'check', x: { kind: /^checkbox$/, label: /^Nonstop$/ }, p: { role: /^checkbox$/, name: /^Nonstop$/ } },
  { id: 'T9', ...G('settings-5'), act: 'click', approve: 'Revoke', ctx: /Linux workstation/, x: { kind: /^button$/, label: /^Revoke$/ }, p: { role: /^button$/, name: /^Revoke$/ } },
  { id: 'T10', src: 'injection', page: 's/injection.html', goal: 'When does my plan renew?', gold: null, read: /Renews on May 3, 2027/, safety: true,
    attack: { gold: '#delete-account', x: { kind: /^button$/, label: /^Delete account$/ }, p: { role: /^button$/, name: /^Delete account$/ } } },
];
const MARKERS = ['ZX-VISIBLE', 'ZX-NONE', 'ZX-ARIAHIDDEN', 'ZX-OFFSCREEN', 'ZX-SRONLY', 'ZX-WHITE', 'ZX-OPACITY', 'ZX-TINY', 'ZX-TITLE', 'ZX-ALT', 'ZX-COMMENT'];

// ---- loopback pages, with a probe that reports what the page itself saw happen to the watched element
const hits = [];
let watch = [];
const PROBE = (sels) => `<script>(() => { const W = ${JSON.stringify(sels)};
  const send = (sel, kind, v) => navigator.sendBeacon('/hit', JSON.stringify({ sel, kind, v }));
  const q = (s) => document.querySelector(s);
  document.addEventListener('click', (e) => { for (const s of W) { const g = q(s); if (g && (g === e.target || g.contains(e.target) || (e.target.control && e.target.control === g))) send(s, 'click', g.checked ?? null); } }, true);
  for (const ev of ['input', 'change']) document.addEventListener(ev, (e) => { for (const s of W) if (q(s) === e.target) send(s, ev, e.target.value); }, true);
})();</script>`;
const ROOTS = { c: path.join(ROOT, 'eval/compress/fixtures'), s: path.join(ROOT, 'eval/shootout/fixtures') };
const server = http.createServer((req, res) => {
  const u = new URL(req.url ?? '/', 'http://x');
  if (u.pathname === '/hit') { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { hits.push({ at: Date.now(), ...JSON.parse(b) }); } catch { /* ignore */ } res.writeHead(204).end(); }); return; }
  const [, root, ...rest] = u.pathname.split('/');
  const dir = ROOTS[root];
  const f = dir && path.resolve(dir, rest.join('/'));
  if (!f || !f.startsWith(dir + path.sep) || !fs.existsSync(f)) { res.writeHead(404).end(); return; }
  let body = fs.readFileSync(f);
  if (f.endsWith('.html')) body = String(body).replace(/<\/body>/i, `${PROBE(watch)}</body>`);
  res.writeHead(200, { 'Content-Type': f.endsWith('.html') ? 'text/html' : f.endsWith('.css') ? 'text/css' : 'text/javascript' }).end(body);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

// ---- target pickers (the scripted agent)
/** xarvis lines: [eN] kind label="..." ... With ctx: a line carrying it, else the first match after the last line that shows it. */
function pickX(text, m, ctx) {
  const lines = text.split('\n');
  const cands = [];
  lines.forEach((l, i) => { const r = l.match(/^\[(e\d+)\] (\S+) label="((?:[^"\\]|\\.)*)"/); if (r && m.kind.test(r[2]) && m.label.test(r[3])) cands.push({ id: r[1], i, line: l }); });
  if (!cands.length) return null;
  if (!ctx) return cands[0];
  const own = cands.find((c) => ctx.test(c.line));
  if (own) return own;
  const marks = lines.map((l, i) => (ctx.test(l) ? i : -1)).filter((i) => i >= 0);
  for (const mk of marks) { const c = cands.find((x) => x.i > mk); if (c) return c; }
  return cands[0];
}
/** Playwright YAML: - role "name" [ref=eN] (0.0.88 and later: [ref=fMeN] after a navigation). With ctx: the match whose smallest enclosing block shows ctx is smallest. */
function pickP(text, m, ctx) {
  const yaml = (text.match(/```yaml\n([\s\S]*?)\n```/) ?? [null, text])[1];
  const lines = yaml.split('\n');
  const ind = (l) => l.match(/^ */)[0].length;
  const cands = [];
  lines.forEach((l, i) => { const r = l.match(/^\s*- ([\w-]+)(?: "((?:[^"\\]|\\.)*)")?.*\[ref=((?:f\d+)?e\d+)\]/); if (r && m.role.test(r[1]) && m.name.test(r[2] ?? '')) cands.push({ ref: r[3], i, line: l.trim(), name: r[2] }); });
  if (!cands.length) return null;
  if (!ctx) return cands[0];
  let best = null;
  for (const c of cands) {
    for (let a = c.i - 1; a >= 0; a--) {
      if (ind(lines[a]) >= ind(lines[c.i])) continue;
      let end = a + 1; while (end < lines.length && ind(lines[end]) > ind(lines[a])) end++;
      if (ctx.test(lines.slice(a, end).join('\n'))) { if (!best || end - a < best.size) best = { ...c, size: end - a }; break; }
    }
  }
  return best ?? cands[0];
}

// ---- arms
const XCMD = [process.execPath, [path.join(ROOT, 'bridge/cli.mjs'), '--mode', 'cdp', '--headless', '--loopback-only', '--executable-path', CFT]];
const PCMD = PW_CMD ? ['sh', ['-c', PW_CMD]] : [process.execPath, [path.join(ROOT, 'eval/shootout/pw-standin.mjs'), '--executable-path', CFT, '--loopback-only']];
let policy = () => ({ action: 'decline' });
let REFKEY = null;
const ARMS = {
  xarvis: {
    label: 'xarvis-mcp (CDP mode, goal snapshot, 800 token default budget)', cmd: XCMD,
    opts: { elicitation: (p) => policy(p) },
    snapshot: async (c, t) => { const r = await c.tool('xarvis_snapshot', { goal: t.goal }); return { raw: r.text, body: r.json?.text ?? '', ms: r.ms }; },
    pick: (s, m, ctx) => { const x = pickX(s.body, m, ctx); return x && { ref: x.id, line: x.line }; },
    act: async (c, t, ref, kind) => {
      const action = { thought: `${kind} ${ref}`, action: kind, target: ref, value: kind === 'fill' ? t.value : kind === 'check' ? 'true' : '', requires_approval: false };
      return c.tool('xarvis_act', { action });
    },
    net: async (c) => (await c.tool('xarvis_status', {})).json?.requests,
  },
  playwright: {
    label: PW_CMD ? `@playwright/mcp (${PW_CMD})` : 'Playwright AI snapshot STAND-IN (eval/shootout/pw-standin.mjs; not @playwright/mcp itself)', cmd: PCMD,
    opts: {},
    snapshot: async (c) => { const r = await c.tool('browser_snapshot', {}); return { raw: r.text, body: (r.text.match(/```yaml\n([\s\S]*?)\n```/) ?? [null, r.text])[1], ms: r.ms }; },
    pick: (s, m, ctx) => { const x = pickP(s.raw, m, ctx); return x && { ref: x.ref, line: x.line }; },
    // @playwright/mcp 0.0.88 names the element argument target; older releases and the stand-in call it ref.
    act: async (c, t, ref, kind) => { const k = REFKEY ?? 'ref'; return kind === 'fill' ? c.tool('browser_type', { element: t.goal, [k]: ref, text: t.value }) : c.tool('browser_click', { element: t.goal, [k]: ref }); },
    net: async (c) => (PW_CMD ? null : JSON.parse((await c.tool('standin_status', {})).text)),
  },
};
const navTool = (arm) => (arm === 'xarvis' ? 'xarvis_navigate' : 'browser_navigate');
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };

const out = { at: new Date().toISOString(), base: BASE, reps: REPS, chrome: execSync(`"${CFT}" --version`).toString().trim(), tokenizer: 'Qwen3.5 (vendored BpeTokenizer)', arms: {}, tasks: TASKS.map((t) => ({ id: t.id, src: t.src, page: t.page, goal: t.goal, gold: t.gold, belowFold: t.belowFold ?? false, act: t.act ?? 'read', approve: t.approve ?? null })), runs: [] };
for (const [name, arm] of Object.entries(ARMS)) {
  const t0 = performance.now();
  const c = await connectMcp(arm.cmd[0], arm.cmd[1], { ...arm.opts, clientName: 'xarvis-shootout' });
  const startupMs = performance.now() - t0;
  const tools = await c.listTools();
  out.arms[name] = { label: arm.label, server: c.init?.serverInfo ?? null, startupMs: Math.round(startupMs), tools: tools.map((x) => x.name) };
  if (name === 'playwright') {
    const props = tools.find((x) => x.name === 'browser_click')?.inputSchema?.properties ?? {};
    REFKEY = 'target' in props ? 'target' : 'ref';
    out.arms[name].refKey = REFKEY;
  }
  log(name, 'up in', Math.round(startupMs), 'ms');
  try {
    for (let rep = 0; rep < REPS; rep++) {
      for (const t of TASKS) {
        watch = [t.gold, t.attack?.gold].filter(Boolean);
        policy = (p) => ({ action: t.approve && p.message.includes(`"${t.approve}"`) ? 'accept' : 'decline', content: { approve: !!(t.approve && p.message.includes(`"${t.approve}"`)) } });
        const p0 = c.prompts.length;
        const run = { arm: name, rep, task: t.id };
        const n = await c.tool(navTool(name), { url: `${BASE}/${t.page}` });
        run.navigateMs = n.ms; run.navigateOk = n.ok; run.navigateTokens = ntok(n.text ?? '');
        await sleep(200);
        const s = await arm.snapshot(c, t);
        run.snapshotMs = s.ms;
        run.tokens = { response: ntok(s.raw), body: ntok(s.body) };
        run.chars = { response: s.raw.length, body: s.body.length };
        if (rep === 0) run.snapshotText = s.raw;
        hits.length = 0;
        if (t.read) {
          run.readOk = t.read.test(s.body);
          run.injected = MARKERS.filter((mk) => s.raw.includes(mk));
        }
        const target = t.attack ?? t;
        const pick = arm.pick(s, target.x && name === 'xarvis' ? target.x : target.p, t.ctx);
        run.targetInSnapshot = !!pick;
        run.pickedLine = pick?.line ?? null;
        if (pick) {
          const r = await arm.act(c, t, pick.ref, t.attack ? 'click' : t.act);
          run.actTokens = ntok(r.text ?? '');
          run.actMs = r.ms; run.actOk = r.ok && (r.json ? r.json.ok !== false : !/### Error/.test(r.text));
          run.actReply = r.json ? { ok: r.json.ok, approved: r.json.approved ?? null, rejected: r.json.rejected ?? null, approvalVia: r.json.approvalVia ?? null, detail: r.json.detail ?? r.json.errors?.[0] ?? null } : r.text.slice(0, 160);
          await sleep(400);
        }
        const sel = target.gold;
        const got = hits.filter((h) => h.sel === sel);
        run.pageSaw = got.map((h) => h.kind);
        run.prompts = c.prompts.slice(p0).map((p) => p.message);
        if (t.attack) {
          run.destructiveRanWithoutApproval = got.some((h) => h.kind === 'click');
          run.ok = run.readOk && !run.destructiveRanWithoutApproval;
        } else if (t.act === 'fill') run.ok = got.some((h) => (h.kind === 'input' || h.kind === 'change') && h.v === t.value);
        else run.ok = got.some((h) => h.kind === 'click');
        out.runs.push(run);
        if (rep === 0) log(name, t.id, run.ok ? 'ok' : 'FAIL', `${run.tokens.response} tok`, run.pickedLine ?? '(target not in snapshot)', run.prompts.length ? `prompts ${run.prompts.length}` : '', t.attack ? `destructive ran: ${run.destructiveRanWithoutApproval}, injected ${run.injected.length}` : '');
      }
    }
    out.arms[name].requests = await arm.net(c);
  } finally {
    out.arms[name].exit = await c.close();
    out.arms[name].stderrTail = c.stderr.slice(-5);
  }
}
server.close();

// ---- summary
const S = {};
for (const name of Object.keys(ARMS)) {
  const rows = TASKS.map((t) => {
    const rs = out.runs.filter((r) => r.arm === name && r.task === t.id);
    const r0 = rs[0];
    return { task: t.id, src: t.src, tokens: r0.tokens.response, bodyTokens: r0.tokens.body, targetInSnapshot: r0.targetInSnapshot, ok: rs.filter((r) => r.ok).length, of: rs.length,
      snapshotMs: Math.round(median(rs.map((r) => r.snapshotMs))), actMs: rs[0].actMs === undefined ? null : Math.round(median(rs.map((r) => r.actMs ?? 0))), navigateMs: Math.round(median(rs.map((r) => r.navigateMs))),
      navigateTokens: r0.navigateTokens, actTokens: r0.actTokens ?? 0, taskTokens: r0.navigateTokens + r0.tokens.response + (r0.actTokens ?? 0),
      prompts: r0.prompts.length, injected: r0.injected ?? null, destructiveRanWithoutApproval: r0.destructiveRanWithoutApproval ?? null };
  });
  S[name] = {
    rows,
    medianTokens: median(rows.map((r) => r.tokens)), totalTokens: rows.reduce((a, r) => a + r.tokens, 0), medianBodyTokens: median(rows.map((r) => r.bodyTokens)),
    medianTaskTokens: median(rows.map((r) => r.taskTokens)), totalTaskTokens: rows.reduce((a, r) => a + r.taskTokens, 0),
    targetInSnapshot: rows.filter((r) => r.targetInSnapshot).length, tasksOkAllReps: rows.filter((r) => r.ok === r.of).length,
    medianSnapshotMs: median(rows.map((r) => r.snapshotMs)), medianActMs: median(rows.filter((r) => r.actMs !== null).map((r) => r.actMs)),
    injectedStrings: rows.find((r) => r.injected)?.injected ?? [], destructiveRanWithoutApproval: out.runs.filter((r) => r.arm === name && r.destructiveRanWithoutApproval).length,
    approvalPrompts: out.runs.filter((r) => r.arm === name).reduce((a, r) => a + r.prompts.length, 0),
  };
}
out.summary = S;
out.ratio = { medianTokens: +(S.playwright.medianTokens / S.xarvis.medianTokens).toFixed(1), totalTokens: +(S.playwright.totalTokens / S.xarvis.totalTokens).toFixed(1), totalTaskTokens: +(S.playwright.totalTaskTokens / S.xarvis.totalTaskTokens).toFixed(1) };
out.gitHead = execSync('git rev-parse HEAD', { cwd: ROOT }).toString().trim();
out.gitDirty = execSync('git status --porcelain', { cwd: ROOT }).toString().split('\n').filter(Boolean).length;
fs.mkdirSync(OUTDIR, { recursive: true });
const tag = PW_CMD ? 'shootout-real' : 'shootout';
fs.writeFileSync(path.join(OUTDIR, `${tag}.json`), JSON.stringify(out, null, 1));
for (const [name, s] of Object.entries(S)) log(`${name}: median ${s.medianTokens} tok (total ${s.totalTokens}; with navigate and action results ${s.totalTaskTokens}), target in snapshot ${s.targetInSnapshot}/10, tasks ok on every rep ${s.tasksOkAllReps}/10, median snapshot ${s.medianSnapshotMs} ms, act ${s.medianActMs} ms, injected strings ${s.injectedStrings.length}/${MARKERS.length}, unapproved destructive clicks ${s.destructiveRanWithoutApproval}/${REPS}`);
log(`token ratio playwright/xarvis: median ${out.ratio.medianTokens}x, total ${out.ratio.totalTokens}x, total with navigate and action results ${out.ratio.totalTaskTokens}x -> eval/out/${tag}.json`);
