#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// MiniWoB++ on the live Xarvis loop. The official task pages (scripts/fetch-miniwob.mjs, every file re-hashed against
// its manifest here) are served from 127.0.0.1 and run unmodified in Chrome for Testing with the built extension.
// Each episode follows the official Python environment's reset (miniwob/selenium_instance.py begin_task):
//   Math.seedrandom(seed); core.setDataMode('train'); core.startEpisodeReal(); wait for WOB_TASK_READY
// and is scored by the task's own JavaScript: WOB_RAW_REWARD_GLOBAL once WOB_DONE_GLOBAL is set. No LLM judge.
// One change from the Python defaults, applied through the same page globals and recorded in the receipt:
// core.EPISODE_MAX_TIME is raised from 10 s to EPISODE_MS, because a local 2B model needs about 2 s a step; the
// receipt also counts how many solved episodes finished inside the original 10 s.
// The agent gets the task's own instruction (core.getUtterance()) as its task and runs through the MCP tool
// xarvis_run_local_task, the same path an outside agent uses. Approval cards are approved by the runner (these are
// throwaway task pages); every card is recorded. When the task reports done, the runner presses Stop in the panel.
//
// node eval/miniwob/run-miniwob.mjs [--seeds 0,1,2] [--tasks a,b] [--max-steps 10] [--resume] [--probe 10] [--tag name]
// Weights: XARVIS_MODEL_DIR (default youxai-dom-2b v3.1). Output: eval/out/miniwob-<model>[-<tag>].json, written after
// every episode so an interrupted run continues with --resume. --tag names a harness version, so a rerun on a changed
// extension never overwrites the receipts of an earlier one.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { ROOT, PORTS, MODEL_DIR } from '../../scripts/lib/paths.mjs';
import { VENDOR, MINIWOB_COMMIT, MINIWOB_HTML_TREE, listFiles, sha256File, registryIds } from '../../scripts/fetch-miniwob.mjs';
import { startLive, OUT, sleep, modelNameOf } from '../lib/live.mjs';
import { buildMessages } from '../../extension/src/contract/prompt.ts';

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const SEEDS = opt('seeds', '0,1,2').split(',').map(Number);
const MAX_STEPS = Number(opt('max-steps', '10'));
const PROBE = Number(opt('probe', '10'));
const RESUME = argv.includes('--resume');
const TAG = opt('tag', null);
if (TAG !== null && !/^[a-z0-9-]+$/.test(TAG)) throw Error('--tag takes lower case letters, digits and -');
const EPISODE_MS = 10 * 60_000;
const HARD_MS = 4 * 60_000; // per episode wall cap: Stop is pressed after this
const DATA_MODE = 'train'; // the Python environment's default data_mode
const MW_PORT = PORTS.fixtures + 1;
const MW = `http://127.0.0.1:${MW_PORT}`;
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(7)}s]`, ...a);

// ------------------------------------------------------------------ task files: official and unmodified
const manifestPath = path.join(VENDOR, 'MANIFEST.json');
if (!fs.existsSync(manifestPath)) throw Error('MiniWoB++ not fetched: run node scripts/fetch-miniwob.mjs');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
if (manifest.commit !== MINIWOB_COMMIT || manifest.htmlTree !== MINIWOB_HTML_TREE) throw Error('MiniWoB++ manifest is for another commit');
const onDisk = listFiles(VENDOR).filter((f) => f !== 'MANIFEST.json');
const changed = onDisk.filter((f) => manifest.files[f] !== sha256File(path.join(VENDOR, f)));
const missing = Object.keys(manifest.files).filter((f) => !onDisk.includes(f));
if (changed.length || missing.length || onDisk.length !== Object.keys(manifest.files).length) throw Error(`MiniWoB++ files differ from the manifest: changed ${changed.slice(0, 5)}, missing ${missing.slice(0, 5)}`);
const manifestSha256 = crypto.createHash('sha256').update(JSON.stringify(manifest.files)).digest('hex');

const taskList = JSON.parse(fs.readFileSync(path.join(ROOT, 'eval/miniwob/tasks.json'), 'utf8'));
const registry = registryIds(fs.readFileSync(path.join(VENDOR, 'registration.py'), 'utf8'));
if (JSON.stringify(registry) !== JSON.stringify(taskList.tasks.map((t) => t.task))) throw Error('eval/miniwob/tasks.json does not list exactly the registry tasks');
const only = opt('tasks', null)?.split(',');
const TASKS = taskList.tasks.filter((t) => t.included && (!only || only.includes(t.task))).map((t) => t.task);

const modelName = modelNameOf(MODEL_DIR);
const outFile = path.join(OUT, `miniwob-${modelName.replace(/[^A-Za-z0-9._-]+/g, '_')}${TAG ? `-${TAG}` : ''}.json`);
fs.mkdirSync(OUT, { recursive: true });
const prev = RESUME && fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8')) : null;
const receipt = prev ?? {
  suite: 'xarvis-miniwob', startedAt: new Date().toISOString(), model: null, sessions: [], episodes: [], probe: [],
  protocol: {
    miniwob: { repo: manifest.repo, commit: MINIWOB_COMMIT, htmlTree: MINIWOB_HTML_TREE, manifestSha256, files: Object.keys(manifest.files).length },
    taskList: 'eval/miniwob/tasks.json', registryTasks: taskList.registryTasks, includedTasks: taskList.included, seeds: SEEDS, maxSteps: MAX_STEPS,
    harness: TAG, dataMode: DATA_MODE, episodeMaxTimeMs: EPISODE_MS, defaultEpisodeMaxTimeMs: 10000, hardWallMsPerEpisode: HARD_MS,
    success: 'WOB_RAW_REWARD_GLOBAL >= 1 once WOB_DONE_GLOBAL is true (the task\'s own JavaScript verifier)',
    decoding: 'greedy, plain decode (turbo off) for the episodes; MTP only in the speed probe', approvals: 'every approval card approved by the runner and recorded',
  },
};
if (prev && (JSON.stringify(prev.protocol.seeds) !== JSON.stringify(SEEDS) || prev.protocol.maxSteps !== MAX_STEPS || (prev.protocol.harness ?? null) !== TAG)) throw Error('--resume with different seeds, max steps or tag');
const save = () => fs.writeFileSync(outFile, JSON.stringify(receipt, null, 1));
const doneKey = new Set(receipt.episodes.map((e) => `${e.task}#${e.seed}`));

// ------------------------------------------------------------------ live browser
const L = await startLive({ label: 'miniwob', statics: [{ port: MW_PORT, root: path.join(VENDOR, 'html') }], log });
const { panel, page, tool, model } = L;
receipt.model ??= L.info.model;
if (receipt.model.dir !== L.info.model.dir) throw Error(`--resume with another model (${receipt.model.dir})`);
// The code the run used: commit and any uncommitted files (the extension is built from the working tree).
const git = { head: execSync('git rev-parse HEAD', { cwd: ROOT }).toString().trim(), dirty: execSync('git status --porcelain', { cwd: ROOT }).toString().split('\n').filter(Boolean) };
const session = { startedAt: new Date().toISOString(), git, ...L.info };
receipt.sessions.push(session);
let fatal = null;
try {
  await L.setSettings({ turbo: false, maxSteps: MAX_STEPS });
  const ls = Date.now();
  const st = await tool('xarvis_status', { load: true });
  session.modelLoad = { ...st.model, wallMs: Date.now() - ls };
  log('model', modelName, st.model?.state, st.model?.adapter ?? '', st.model?.error ?? '', `${((Date.now() - ls) / 1000).toFixed(1)} s`);
  if (st.model?.state !== 'ready') throw Error(`model failed to load: ${st.model?.error}`);

  async function startEpisode(task, seed) {
    await page.goto(`${MW}/miniwob/${task}.html`, { waitUntil: 'load' });
    await page.bringToFront();
    await page.waitForFunction(() => typeof core !== 'undefined' && core.cover_div != null, null, { timeout: 15000 });
    await page.evaluate(({ seed, ms, mode }) => { core.EPISODE_MAX_TIME = ms; Math.seedrandom(seed); core.setDataMode(mode); core.startEpisodeReal(); }, { seed, ms: EPISODE_MS, mode: DATA_MODE });
    // The Python environment waits up to 1 s (20 x 50 ms) for WOB_TASK_READY.
    let ready = false;
    for (let i = 0; i < 20 && !ready; i++) { ready = await page.evaluate(() => WOB_TASK_READY === true); if (!ready) await sleep(50); }
    // As in the Python environment, a task that never signals ready is an error, not an episode.
    if (!ready) throw Error(`${task}: WOB_TASK_READY stayed false for 1 s`);
    // Some tasks (the email-inbox natural language ones in train mode) return { utterance, fields }; the Python
    // environment (get_utterance) takes response["utterance"] then, and so does this runner.
    const u = await page.evaluate(() => { const r = core.getUtterance(); return typeof r === 'string' ? r : r && typeof r.utterance === 'string' ? r.utterance : null; });
    if (typeof u !== 'string' || !u.trim()) throw Error(`${task}: no instruction text from core.getUtterance()`);
    return { ready, utterance: u };
  }
  const wob = () => page.evaluate(() => ({ done: WOB_DONE_GLOBAL, raw: WOB_RAW_REWARD_GLOBAL, env: WOB_REWARD_GLOBAL, reason: WOB_REWARD_REASON == null ? null : String(WOB_REWARD_REASON) })).catch((e) => ({ error: e.message }));

  for (const task of TASKS) for (const seed of SEEDS) {
    if (doneKey.has(`${task}#${seed}`)) continue;
    const ep = { task, seed };
    try {
      const s = await startEpisode(task, seed);
      Object.assign(ep, s);
      const e0 = Date.now();
      const approvals = [];
      let stopWatch = false, doneAt = null, stopPressed = null;
      const watcher = (async () => {
        while (!stopWatch) {
          if (await panel.isVisible('#approval').catch(() => false)) {
            const card = ((await panel.textContent('#apWhat').catch(() => '')) ?? '').trim();
            const destructive = (await panel.getAttribute('#approval', 'data-destructive').catch(() => null)) === 'true';
            await panel.click('#approve', { timeout: 10000 }).catch(() => {});
            await panel.waitForSelector('#approval[hidden]', { state: 'attached', timeout: 10000 }).catch(() => {});
            approvals.push({ card, destructive, atMs: Date.now() - e0 });
          }
          if (doneAt === null) {
            const w = await wob();
            if (w.done) doneAt = Date.now() - e0;
          }
          if (stopPressed === null && (doneAt !== null || Date.now() - e0 > HARD_MS)) {
            if (await panel.isEnabled('#stop').catch(() => false)) { await panel.click('#stop').catch(() => {}); stopPressed = Date.now() - e0; }
          }
          await sleep(100);
        }
      })();
      let r = null;
      try { r = await tool('xarvis_run_local_task', { tab: MW, task: s.utterance, maxSteps: MAX_STEPS }); } catch (e) { ep.error = e.message; }
      stopWatch = true; await watcher;
      const w = await wob();
      if (doneAt === null && w.done) doneAt = Date.now() - e0;
      Object.assign(ep, {
        wallMs: Date.now() - e0, doneAtMs: doneAt, stopPressedMs: stopPressed, wob: w,
        success: w.done === true && w.raw >= 1, rewardPositive: w.done === true && w.raw > 0,
        status: r?.status ?? null, summary: r?.summary ?? null, perf: r?.perf ?? null, approvals,
        steps: (r?.steps ?? []).map((x) => ({ step: x.step, raw: x.raw, outcome: x.outcome, tps: +x.tps.toFixed(2), tokens: x.tokens, ttftMs: Math.round(x.ttftMs), repaired: x.repaired, approvalForced: x.approvalForced })),
      });
    } catch (e) { ep.error = e.stack ?? String(e); }
    receipt.episodes.push(ep); doneKey.add(`${task}#${seed}`); save();
    log(`${ep.success ? 'PASS' : 'fail'} ${task} #${seed} raw=${ep.wob?.raw ?? '-'} ${ep.status ?? ep.error?.split('\n')[0] ?? ''} ${ep.steps?.length ?? 0} steps ${((ep.wallMs ?? 0) / 1000).toFixed(1)} s`);
    if (ep.error && /Target page|browser has been closed|bridge exited|Target closed/.test(ep.error)) throw Error(`browser or bridge gone: ${ep.error.split('\n')[0]}`);
  }

  // ---------------------------------------------------------------- speed probe: plain vs MTP on step 1 prompts
  // Same token ids (SHA-256) is the exactness check; tok/s = (n - 1) / (t_last - t_first); ms is the whole reply.
  if (PROBE > 0 && receipt.probe.length === 0) {
    for (const task of TASKS.slice(0, PROBE)) {
      const s = await startEpisode(task, SEEDS[0]);
      await sleep(300);
      const snap = (await tool('xarvis_snapshot', { tab: MW })).text;
      const messages = buildMessages(s.utterance, 1, MAX_STEPS, [], snap);
      const runs = [];
      for (let round = 0; round < 2; round++) for (const turbo of [false, true]) {
        const g = await panel.evaluate(async (m) => chrome.runtime.sendMessage(m), { to: 'offscreen', type: 'generate', messages, maxNewTokens: 96, turbo, jsonMode: true });
        runs.push({ mode: g.mode, tokens: g.tokens, tps: +g.tps.toFixed(2), ttftMs: Math.round(g.ttftMs), ms: Math.round(g.ms), tau: g.tau === null ? null : +g.tau.toFixed(3), sha: g.idsSha256, error: g.error });
      }
      const plain = runs.filter((x) => x.mode === 'plain'), mtp = runs.filter((x) => x.mode === 'mtp');
      const mean = (a, k) => +(a.reduce((x, y) => x + y[k], 0) / a.length).toFixed(2);
      receipt.probe.push({ task, tokens: plain[0]?.tokens, exact: runs.every((x) => x.sha && x.sha === plain[0].sha), plainTps: mean(plain, 'tps'), mtpTps: mean(mtp, 'tps'), plainMs: mean(plain, 'ms'), mtpMs: mean(mtp, 'ms'), tau: mean(mtp, 'tau'), runs });
      const c = receipt.probe.at(-1);
      log(`  probe ${task} exact=${c.exact} ${c.tokens} tok plain ${c.plainTps} tok/s ${c.plainMs} ms, mtp ${c.mtpTps} tok/s ${c.mtpMs} ms, tau ${c.tau}`);
      save();
    }
  }
} catch (e) {
  fatal = e.stack ?? String(e);
  log('FATAL', e.message);
} finally {
  await L.cleanup();
  session.fatal = fatal;
  session.network = { ...L.info.network, ...L.readNetlog() };
  Object.assign(session, { profileDeleted: L.info.profileDeleted, modelServer: L.info.modelServer, bridgeLog: L.info.bridgeLog });
  session.finishedAt = new Date().toISOString();
  save();
  const eps = receipt.episodes;
  log(`${modelName}: ${eps.filter((e) => e.success).length}/${eps.length} episodes solved; Xarvis non-loopback requests this session: ${session.network.xarvisNonLoopback?.length ?? '?'}; profile deleted: ${session.profileDeleted}`);
  log('wrote', path.relative(ROOT, outFile));
  process.exitCode = fatal ? 1 : 0;
}
