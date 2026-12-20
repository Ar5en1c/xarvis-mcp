#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Spec step 3 gate: the xarvis-mcp tarball installs into an empty folder and works from its bin, with no network.
// npm runs with --offline. The two dependencies come from this repo's node_modules, repacked with npm pack (the same
// pinned versions; a registry install is the Monday check). Then, through the installed bin over MCP stdio:
// tools/list, navigate and snapshot a loopback page in CDP mode, a destructive click refused for a client without
// elicitation, the browser found with no flag (playwright-core's Chrome for Testing), the no-browser message, and the
// tarball holding no eval, tests or docs. The temp folder is deleted at the end.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawnSync } from 'node:child_process';
import { ROOT } from '../scripts/lib/paths.mjs';
import { connectMcp } from './lib/mcp-client.mjs';
import { NO_BROWSER } from '../bridge/drivers/cdp.mjs';

const results = [];
const check = (name, ok, got) => { results.push({ name, ok: !!ok, got }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `\n     ${JSON.stringify(got)?.slice(0, 500)}`}`); };
const npm = (args, cwd) => execFileSync('npm', args, { cwd, encoding: 'utf8', env: { ...process.env, npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false' } });

const build = JSON.parse(execFileSync(process.execPath, [path.join(ROOT, 'scripts/build-mcp.mjs'), '--pack'], { cwd: ROOT, encoding: 'utf8' }));
const tarball = path.join(ROOT, build.tarball.file);
check('tarball holds only the package files (no eval, tests, docs, src)', build.tarball.files.every((f) => !/^(eval|tests|docs|extension|bridge|scripts|schema)\//.test(f)) && build.tarball.files.includes('cli.mjs') && build.tarball.files.includes('page/content.js'), build.tarball.files);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-pack-'));
const server = http.createServer((req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Pack test</title><h1>Billing</h1><p>Plan: Pro, renews May 3.</p><button onclick="document.title=\'deleted\'">Delete account</button>'));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const URL0 = `http://127.0.0.1:${server.address().port}/`;
const info = { tarball: build.tarball, dir };
try {
  for (const dep of Object.keys(build.dependencies)) npm(['pack', path.join(ROOT, 'node_modules', dep), '--pack-destination', dir, '--silent'], dir);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'pack-test', private: true }));
  const deps = fs.readdirSync(dir).filter((f) => f.endsWith('.tgz')).map((f) => `./${f}`);
  const t0 = Date.now();
  npm(['install', '--offline', '--no-package-lock', ...deps, tarball], dir);
  info.installMs = Date.now() - t0;
  const inst = path.join(dir, 'node_modules/xarvis-mcp');
  const installed = fs.readdirSync(inst, { recursive: true }).map(String).sort();
  check('npm install --offline of the tarball into an empty folder', fs.existsSync(path.join(dir, 'node_modules/.bin/xarvis-mcp')) && installed.includes('cli.mjs'), installed);
  const bin = path.join(dir, 'node_modules/.bin/xarvis-mcp');
  const ver = spawnSync(bin, ['--version'], { encoding: 'utf8', cwd: dir });
  check('xarvis-mcp --version from the installed bin', ver.status === 0 && ver.stdout.trim() === build.version, { status: ver.status, out: ver.stdout, err: ver.stderr });
  const help = spawnSync(bin, ['--help'], { encoding: 'utf8', cwd: dir });
  check('--help states where snapshots go', help.status === 0 && /Snapshots go only to the MCP client that asked/.test(help.stdout), help.stdout.slice(-200));

  // No browser anywhere: a bad --executable-path, and playwright-core pointed at an empty browsers folder.
  for (const [what, args, env] of [['a missing --executable-path', ['--mode', 'cdp', '--executable-path', path.join(dir, 'no-chrome')], {}], ['no Chrome for Testing installed', ['--mode', 'cdp'], { PLAYWRIGHT_BROWSERS_PATH: path.join(dir, 'empty'), XARVIS_CHROME: '' }]]) {
    const r = spawnSync(bin, args, { encoding: 'utf8', cwd: dir, input: '', env: { ...process.env, ...env }, timeout: 30_000 });
    check(`no browser (${what}): exit 3 with the one line message`, r.status === 3 && r.stderr.trim() === NO_BROWSER, { status: r.status, stderr: r.stderr });
  }

  // Through MCP stdio, with the browser found the default way (no flag): playwright-core's Chrome for Testing.
  const env = { ...process.env, XARVIS_CHROME: '' };
  delete env.XARVIS_CHROME;
  const c = await connectMcp(bin, ['--mode', 'cdp', '--headless', '--loopback-only'], { cwd: dir, env });
  try {
    const tools = await c.listTools();
    check('tools/list from the installed package: 7 tools', tools.length === 7, tools.map((t) => t.name));
    const nav = await c.tool('xarvis_navigate', { url: URL0 });
    check('navigate to a loopback page', nav.ok && nav.json?.title === 'Pack test', nav.text);
    const snap = await c.tool('xarvis_snapshot', { goal: 'delete my account' });
    info.snapshot = snap.json?.text;
    check('snapshot in CDP mode from the installed package', snap.ok && /^XARVIS\/SNAPSHOT v1/.test(snap.json?.text) && /# Plan: Pro, renews May 3\./.test(snap.json.text) && /\[e1\] button label="Delete account" risk="destructive"/.test(snap.json.text), snap.text);
    const act = await c.tool('xarvis_act', { action: { thought: 'x', action: 'click', target: 'e1', value: '', requires_approval: false } });
    const st = await c.tool('xarvis_status', {});
    check('destructive click refused for a client without elicitation', act.ok && act.json?.rejected && act.json?.approvalVia === 'none' && st.json?.tabs?.[0]?.title === 'Pack test', act.text);
    info.status = { browser: st.json?.browser, requests: st.json?.requests, profile: st.json?.profile };
    check('only loopback requests', st.json?.requests?.nonLoopback === 0, st.json?.requests);
    check('the bundled extension bridge did not start in CDP mode', !c.stderr.some((l) => /bridge listening/.test(l)), c.stderr);
  } finally {
    info.exit = await c.close();
    info.stderr = c.stderr;
  }
  check('server exits cleanly when the client closes stdin', info.exit.code === 0, info.exit);
  // A client that can ask: the same click is put to the human and runs once approved.
  const ok = await connectMcp(bin, ['--mode', 'cdp', '--headless', '--loopback-only'], { cwd: dir, env, elicitation: () => ({ action: 'accept', content: { approve: true } }) });
  try {
    await ok.tool('xarvis_navigate', { url: URL0 });
    await ok.tool('xarvis_snapshot', {});
    const r = await ok.tool('xarvis_act', { action: { thought: 'x', action: 'click', target: 'e1', value: '', requires_approval: false } });
    const title = (await ok.tool('xarvis_status', {})).json?.tabs?.[0]?.title;
    check('with elicitation: one prompt, approved, the click ran', r.json?.ok && r.json?.approved && r.json?.approvalVia === 'elicitation' && ok.prompts.length === 1 && title === 'deleted', { r: r.text, title, prompts: ok.prompts.length });
  } finally { await ok.close(); }
  const leftover = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('xarvis-mcp-'));
  check('no temp browser profile left behind', leftover.length === 0, leftover);
} finally {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
check('temp install folder deleted', !fs.existsSync(dir), dir);
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} pack checks pass (tarball ${build.tarball.size} bytes, ${build.tarball.files.length} files, offline install ${info.installMs} ms)`);
fs.mkdirSync(path.join(ROOT, 'eval/out'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'eval/out/pack-test.json'), JSON.stringify({ at: new Date().toISOString(), gitHead: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(), ...info, results }, null, 1));
process.exit(failed ? 1 : 0);
