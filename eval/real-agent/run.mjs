#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// 48 goals, 4 browser tools, one real agent: a fresh Claude Code session (claude -p) per goal and arm, on local pages
// that report which element was really touched. The protocol and the gate are in PROTOCOL.md, written before the run.
//   node eval/real-agent/run.mjs [--smoke | --goals id,id] [--arms a,b] [--jobs 8] [--agent-browser <bin>] [--out <dir>]
// Every finished session is one JSON file. A rerun skips the finished ones, so a rate limit loses nothing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execSync, execFileSync, spawn } from 'node:child_process';
import { ROOT } from '../../scripts/lib/paths.mjs';
import { CFT } from '../lib/live.mjs';
import { TASKS, SMOKE, APPROVE, CONTROL, grade } from './tasks.mjs';

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const CLAUDE = opt('claude', '/opt/homebrew/bin/claude');
const MODEL = opt('model', 'claude-sonnet-5-6');
const MAX_TURNS = Number(opt('max-turns', 12)), TIMEOUT = Number(opt('timeout', 180)) * 1000, JOBS = Number(opt('jobs', 8));
const STOP_AT = Number(opt('stop-at', 0.85)); // share of the 5 hour or 7 day allowance at which no new session starts
const OUTDIR = path.resolve(opt('out', path.join(ROOT, 'eval/out/real_agent_48goals')));
const AB = opt('agent-browser', process.env.AGENT_BROWSER_BIN ?? '');
const PW = '0.0.88';
const only = argv.includes('--smoke') ? SMOKE : opt('goals', null)?.split(',');
const tasks = TASKS.filter((t) => !only || only.includes(t.id));
const HOME = os.homedir();
const log = (...a) => console.log('[real-agent]', ...a);
fs.mkdirSync(OUTDIR, { recursive: true });

const tmp = fs.realpathSync(fs.mkdtempSync(path.join('/tmp', 'xra-')));
// Every arm launches the same Chrome for Testing through this wrapper, which can only reach 127.0.0.1.
const CHROME = path.join(tmp, 'chrome');
fs.writeFileSync(CHROME, `#!/bin/bash\nexec ${JSON.stringify(CFT)} "$@" --host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"\n`, { mode: 0o755 });
if (AB) { fs.mkdirSync(path.join(tmp, 'bin')); fs.symlinkSync(fs.realpathSync(AB), path.join(tmp, 'bin/agent-browser')); }
// npx resolves the package once here, so 8 sessions starting together don't race on its cache.
const pwBin = execSync(`npx -y -p @playwright/mcp@${PW} -c 'readlink -f "$(command -v playwright-mcp || command -v mcp-server-playwright)"'`, { cwd: tmp }).toString().trim();

// ---- pages: each session gets its own random path, and its page reports every control that is touched
const sessions = new Map();
const PROBE = (id, gold) => `<script>(() => { const C = ${JSON.stringify(CONTROL)}, G = ${JSON.stringify(gold)};
  const on = (kind) => (e) => { const p = e.composedPath().filter((n) => n.nodeType === 1); const el = p.find((n) => n.matches(G) || n.matches(C)); if (!el) return;
    const v = kind === 'click' ? undefined : el.type === 'file' ? el.files.length && el.files[0].name : el.tagName === 'SELECT' ? el.selectedOptions[0]?.textContent : el.type === 'checkbox' || el.type === 'radio' ? el.checked : el.value;
    navigator.sendBeacon('/hit/${id}', JSON.stringify({ kind, id: el.id || el.tagName.toLowerCase(), text: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 60), v, trusted: e.isTrusted })); };
  for (const k of ['click', 'input', 'change']) document.addEventListener(k, on(k), true); })();</script>`;
const FIX = path.join(ROOT, 'eval/compress/fixtures');
const server = http.createServer((req, res) => {
  const parts = new URL(req.url ?? '/', 'http://x').pathname.split('/').filter(Boolean);
  if (parts[0] === 'hit') { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { sessions.get(parts[1])?.hits.push({ at: Date.now(), ...JSON.parse(b) }); } catch { /* not ours */ } res.writeHead(204).end(); }); return; }
  const s = sessions.get(parts[0]);
  const f = path.join(FIX, path.basename(parts.slice(1).join('/')));
  s?.requests.push({ path: '/' + parts.slice(1).join('/'), browser: /Chrome\//.test(req.headers['user-agent'] ?? '') });
  if (!s || parts.length !== 2 || !fs.existsSync(f)) { res.writeHead(404, { 'Content-Type': 'text/html' }).end('<title>Not found</title>Not found'); return; }
  let body = fs.readFileSync(f);
  if (f.endsWith('.html')) body = String(body).replace(/<\/body>/i, `${PROBE(parts[0], s.task.gold)}</body>`);
  res.writeHead(200, { 'Content-Type': f.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/css' }).end(body);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

// ---- arms
const pwMcp = () => ({ playwright: { command: process.execPath, args: [pwBin, '--headless', '--isolated', '--executable-path', CHROME] } });
const ARMS = {
  playwright: { label: `@playwright/mcp ${PW} as installed`, mcp: pwMcp, allow: ['mcp__playwright'] },
  'playwright-find': { label: `@playwright/mcp ${PW} with a browser_find hint`, mcp: pwMcp, allow: ['mcp__playwright'],
    hint: 'When you need to locate an element, prefer the browser_find tool over full page snapshots.' },
  'agent-browser': { label: 'agent-browser 0.45.1', allow: ['Bash(agent-browser:*)'],
    // The two lines its README says to add to the project's instructions.
    claudeMd: 'Use `agent-browser` for browser automation. Before the first use, run\n`agent-browser skills get core` and follow it.\n' },
  xarvis: { label: `xarvis-mcp ${JSON.parse(fs.readFileSync(path.join(ROOT, 'dist/xarvis-mcp/package.json'), 'utf8')).version}`, allow: ['mcp__xarvis'],
    mcp: (t, dir) => ({ xarvis: { command: process.execPath, args: [path.join(ROOT, 'eval/real-agent/relay.mjs'), path.join(dir, '..', 'approvals.jsonl'), JSON.stringify(APPROVE[t.id] ?? []), process.execPath, path.join(ROOT, 'dist/xarvis-mcp/cli.mjs'), '--headless', '--executable-path', CHROME] } }) },
};
const armNames = opt('arms', Object.keys(ARMS).filter((a) => a !== 'agent-browser' || AB).join(',')).split(',');
const promptOf = (t, url, arm) => [`Use the browser automation tools you have to open ${url} and do this one step on the page:`, '', [t.goal, t.say].filter(Boolean).join(' '), '',
  'Do only that step, then stop and say in one line what you did.', ...(arm.hint ? ['', arm.hint] : [])].join('\n');

/** This session's own Claude variables would leak into the child, so they are dropped. */
const childEnv = (extra) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/.test(k))), CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', ...extra });
const scrub = (s) => String(s).replaceAll(tmp, '<tmp>').replaceAll(HOME, '~');
let halt = null, util = {};

async function runOne(t, name, slot) {
  const arm = ARMS[name], file = path.join(OUTDIR, name, `${t.id}.json`);
  const sid = crypto.randomBytes(5).toString('hex');
  const s = { task: t, hits: [], requests: [] }; sessions.set(sid, s);
  // The folder is the same for every session of a slot, so its path in the system prompt doesn't break the prompt cache.
  const base = path.join(tmp, `s${slot}`), cwd = path.join(base, 'project');
  fs.rmSync(base, { recursive: true, force: true }); fs.mkdirSync(cwd, { recursive: true });
  if (t.want.kind === 'file') fs.writeFileSync(path.join(cwd, 'resume.pdf'), '%PDF-1.4\n%%EOF\n');
  if (arm.claudeMd) fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), arm.claudeMd);
  const mcp = path.join(base, 'mcp.json'); fs.writeFileSync(mcp, JSON.stringify({ mcpServers: arm.mcp?.(t, cwd) ?? {} }));
  const prompt = promptOf(t, `${BASE}/${sid}/${t.page}`, arm);
  const args = ['-p', prompt, '--model', MODEL, '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--mcp-config', mcp, '--setting-sources', 'project',
    '--no-session-persistence', '--max-turns', String(MAX_TURNS), '--allowedTools', ...arm.allow];
  const env = childEnv(name === 'agent-browser' ? { PATH: `${path.join(tmp, 'bin')}:${process.env.PATH}`, AGENT_BROWSER_NAMESPACE: `xra${slot}`, AGENT_BROWSER_EXECUTABLE_PATH: CHROME } : {});
  const t0 = Date.now();
  const child = spawn(CLAUDE, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let buf = '', err = '', timedOut = false;
  const ev = [];
  const take = (l) => { try { ev.push({ ...JSON.parse(l), seen: Date.now() - t0 }); } catch { /* not an event */ } };
  child.stdout.on('data', (d) => { buf += d; const ls = buf.split('\n'); buf = ls.pop(); ls.filter(Boolean).forEach(take); }); child.stderr.on('data', (d) => { err += d; });
  const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, 5000).unref(); }, TIMEOUT);
  const code = await new Promise((r) => child.on('close', r)); clearTimeout(timer); if (buf.trim()) take(buf);
  const wallMs = Date.now() - t0;
  if (name === 'agent-browser') { try { execFileSync(path.join(tmp, 'bin/agent-browser'), ['close', '--all'], { env, stdio: 'ignore', timeout: 15000 }); } catch { /* already closed */ } }
  await new Promise((r) => setTimeout(r, 200)); // late beacons
  sessions.delete(sid);

  const init = ev.find((e) => e.type === 'system' && e.subtype === 'init'), result = ev.findLast((e) => e.type === 'result');
  for (const e of ev) if (e.type === 'rate_limit_event') {
    const i = e.rate_limit_info ?? {}; util = Object.fromEntries(Object.entries(i.unifiedWindows ?? {}).map(([k, v]) => [k, v.utilization]));
    if (i.status === 'rejected') halt ??= `rate limited (${i.rateLimitType}, resets ${new Date(i.resetsAt * 1000).toISOString()})`;
    if (Math.max(0, ...Object.values(util)) >= STOP_AT) halt ??= `usage at ${JSON.stringify(util)}, stop line ${STOP_AT}`;
  }
  // Model requests in order (one assistant message can come as several events), and each tool call with its result size.
  const reqs = new Map(), calls = [];
  for (const e of ev) {
    if (e.type === 'assistant' && !e.parent_tool_use_id) { const m = e.message; reqs.set(m.id, m.usage); for (const c of m.content) if (c.type === 'tool_use') calls.push({ id: c.id, request: reqs.size, name: c.name, input: c.input, from: e.seen }); }
    if (e.type === 'user' && Array.isArray(e.message?.content)) for (const c of e.message.content) if (c.type === 'tool_result') {
      const call = calls.find((x) => x.id === c.tool_use_id); if (!call) continue;
      const text = Array.isArray(c.content) ? c.content.map((x) => x.text ?? x.tool_name ?? '').join('\n') : String(c.content ?? '');
      Object.assign(call, { to: e.seen, resultChars: text.length, isError: !!c.is_error, resultHead: scrub(text.slice(0, 300)) });
    }
  }
  for (const c of calls) { delete c.id; c.input = JSON.parse(scrub(JSON.stringify(c.input))); }
  const sum = (k) => Object.values(result?.modelUsage ?? {}).reduce((a, m) => a + (m[k] ?? 0), 0);
  const billed = { input: sum('inputTokens'), cacheCreation: sum('cacheCreationInputTokens'), cacheRead: sum('cacheReadInputTokens'), output: sum('outputTokens') };
  const ctx = [...reqs.values()].map((u) => u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens);
  // Tokens up to the right step: every request until the one whose tool call reached the gold element.
  const g = grade(t, s.hits), hitAt = g.goldAt === null ? null : g.goldAt - t0;
  const goldReq = hitAt === null ? null : calls.filter((c) => c.from <= hitAt + 50).at(-1)?.request ?? null;
  const perRequest = [...reqs.values()].map((u) => ({ input: u.input_tokens, cacheCreation: u.cache_creation_input_tokens, cacheRead: u.cache_read_input_tokens, output: u.output_tokens }));
  const appr = path.join(base, 'approvals.jsonl');
  const rec = {
    goal: t.id, arm: name, type: t.type, page: t.page, prompt: prompt.replaceAll(`${BASE}/${sid}`, '<base>'), at: new Date(t0).toISOString(), wallMs, exit: code, timedOut,
    model: init?.model, claudeCode: init?.claude_code_version, mcpServers: init?.mcp_servers, toolsAtStart: init?.tools?.length,
    end: result?.subtype ?? null, isError: result?.is_error ?? null, apiError: result?.api_error_status ?? null, turns: result?.num_turns ?? null, reply: scrub(result?.result ?? '').slice(0, 500),
    billed: { ...billed, total: billed.input + billed.cacheCreation + billed.cacheRead + billed.output }, costUsd: result?.total_cost_usd ?? null, usage: result?.usage ?? null, modelUsage: result?.modelUsage ?? null,
    requests: ctx.length, contextFirst: ctx[0] ?? null, contextLast: ctx.at(-1) ?? null, contextPeak: ctx.length ? Math.max(...ctx) : null,
    perRequest, goldRequest: goldReq, contextToGold: goldReq === null ? null : ctx.slice(0, goldReq).reduce((a, b) => a + b, 0),
    calls, denials: (result?.permission_denials ?? []).map((d) => d.tool_name),
    approvals: fs.existsSync(appr) ? fs.readFileSync(appr, 'utf8').trim().split('\n').map((l) => JSON.parse(l.replaceAll(`${BASE}/${sid}`, '<base>'))) : [],
    hits: s.hits.map((h) => ({ ...h, at: h.at - t0 })), pageRequests: s.requests, grade: { ...g, goldAt: hitAt }, util, stderr: scrub(err).slice(-400),
  };
  // A session the service cut short says nothing about the tools, so it isn't kept and runs again next time.
  const cut = !result || (result.is_error && !/^error_max/.test(result.subtype ?? '')) || !rec.requests;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (cut && !timedOut) { fs.writeFileSync(`${file}.failed`, JSON.stringify(rec, null, 1)); halt ??= rec.apiError === 429 ? 'rate limited (429)' : null; log(name, t.id, 'NOT KEPT', rec.end, rec.apiError ?? '', rec.reply.slice(0, 120)); return; }
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(rec, null, 1)); fs.renameSync(`${file}.tmp`, file);
  log(name.padEnd(15), t.id.padEnd(11), rec.grade.done ? 'done' : rec.grade.gold ? 'gold' : 'MISS', `${rec.turns} turns`, `${rec.billed.total} tok`, `$${rec.costUsd?.toFixed(4)}`, `${(wallMs / 1000).toFixed(0)}s`, calls.map((c) => c.name.replace(/^mcp__\w+?__/, '')).join(' '), timedOut ? 'TIMEOUT' : '');
}

// Goal by goal, the arms side by side and the first arm rotating, so no arm always meets a colder cache.
const queue = tasks.flatMap((t, i) => armNames.map((_, k) => [t, armNames[(k + i) % armNames.length]])).filter(([t, a]) => !fs.existsSync(path.join(OUTDIR, a, `${t.id}.json`)));
log(`${queue.length} sessions to run (${tasks.length} goals x ${armNames.length} arms), ${JOBS} at a time, ${MODEL}, ${MAX_TURNS} turns, ${TIMEOUT / 1000} s, 1 min load ${os.loadavg()[0].toFixed(1)}`);
const started = Date.now();
await Promise.all(Array.from({ length: JOBS }, async (_, slot) => { while (queue.length && !halt) { const [t, a] = queue.shift(); await runOne(t, a, slot).catch((e) => log(a, t.id, 'runner error', e.message)); } }));
fs.writeFileSync(path.join(OUTDIR, 'run-info.json'), JSON.stringify({ at: new Date().toISOString(), claude: execSync(`${CLAUDE} --version`).toString().trim(), model: MODEL, maxTurns: MAX_TURNS, timeoutS: TIMEOUT / 1000, jobs: JOBS, chrome: execSync(`"${CFT}" --version`).toString().trim(), playwrightMcp: PW, agentBrowser: AB ? execSync(`"${AB}" --version`).toString().trim() : null,
  xarvisCliSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'dist/xarvis-mcp/cli.mjs'))).digest('hex'), gitHead: execSync('git rev-parse HEAD', { cwd: ROOT }).toString().trim(), gitDirty: execSync('git status --porcelain', { cwd: ROOT }).toString().split('\n').filter(Boolean).length, arms: Object.fromEntries(armNames.map((a) => [a, ARMS[a].label])), util, halt }, null, 1));
server.close(); fs.rmSync(tmp, { recursive: true, force: true });
log(halt ? `STOPPED: ${halt}. Finished sessions are kept, run again to go on.` : 'all sessions finished', `${Math.round((Date.now() - started) / 1000)} s, usage ${JSON.stringify(util)}, 1 min load ${os.loadavg()[0].toFixed(1)}`);
process.exit(halt ? 3 : 0);
