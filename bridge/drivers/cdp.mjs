// SPDX-License-Identifier: Apache-2.0
// CdpDriver: extensionless mode for xarvis-mcp. Starts its own Chrome for Testing through playwright-core with a temp
// profile (deleted on close), and runs the same page bundle as the extension:
//   - recorder.js in the page's main world at document start (as the extension's MAIN world content script),
//   - content.js in a CDP isolated world named "xarvis" (Page.addScriptToEvaluateOnNewDocument with worldName), where
//     page scripts cannot see or patch it; the driver calls globalThis.__xarvis(request) there with Runtime.evaluate.
// Actions go through the same gate as extension mode (extension/src/agent/actgate.ts). There is no side panel here, so a
// destructive step is put to the human through the MCP client (elicitation/create). A client that cannot ask, a
// declined or cancelled prompt, a timeout or a closed connection all refuse the step: nothing here approves on its own.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkUpload, sameFile, sizeText, uploadRoots } from './upload.mjs';
import { FIREWALL_MODES, STATE_CHANGING_ACTIONS, analyzeUntrustedPage, evaluateAction, firewallReasonLines, mergePageAnalyses } from '../firewall/firewall.mjs';
import { docUrlKey, extractResultToText, updateSessionGoal } from '../firewall/extension-wrapper.mjs';
import { actWithGate } from '../../extension/src/agent/actgate.ts';

const WORLD = 'xarvis';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 3) + '...' : t; };
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
export const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const isLoopbackUrl = (u) => { try { const x = new URL(u); return !/^(https?|wss?):$/.test(x.protocol) || LOOPBACK.has(x.hostname); } catch { return true; } };

/** A built page file: next to cli.mjs in the xarvis-mcp package (page/), or dist/extension in the repo (npm run build). */
export function pageAsset(name) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const tries = [path.join(here, 'page', name), path.join(here, '../../dist/extension', name)];
  const f = tries.find((t) => fs.existsSync(t));
  if (!f) throw Error(`page bundle ${name} not found (run npm run build in the repo)`);
  return fs.readFileSync(f, 'utf8');
}

export const NO_BROWSER = 'xarvis-mcp: no Chrome for Testing found. Run `npx playwright-core install chromium` once, or pass --executable-path <path to Chrome>, or use --mode extension with the Xarvis extension.';

/** The browser to launch: the flag, XARVIS_CHROME, or the Chrome for Testing build playwright-core installs. */
export async function findBrowser(explicit) {
  if (explicit) return fs.existsSync(explicit) ? explicit : null;
  if (process.env.XARVIS_CHROME) return fs.existsSync(process.env.XARVIS_CHROME) ? process.env.XARVIS_CHROME : null;
  try { const { chromium } = await import('playwright-core'); const p = chromium.executablePath(); if (p && fs.existsSync(p)) return p; } catch { /* not installed */ }
  return null;
}

// Chrome's own Google services, switched off or pointed at a closed port (the same set the extension E2E uses).
const DEAD = 'http://127.0.0.1:9';
const QUIET_FEATURES = ['AutofillServerCommunication', 'NetworkTimeServiceQuerying', 'PreconnectToSearch', 'NetworkServicePrediction', 'OptimizationGuideModelDownloading', 'OptimizationHintsFetching', 'InterestFeedContentSuggestions', 'MediaRouter'];
export const QUIET_ARGS = [`--disable-features=${QUIET_FEATURES.join(',')}`, `--gcm-checkin-url=${DEAD}/checkin`, `--gcm-registration-url=${DEAD}/register`, `--gcm-mcs-endpoint=${DEAD}`, `--gaia-url=${DEAD}`, `--google-base-url=${DEAD}`, '--no-pings', '--disable-domain-reliability', '--dns-prefetch-disable'];

export const CDP_TOOL_NAMES = ['xarvis_navigate', 'xarvis_tabs', 'xarvis_snapshot', 'xarvis_act', 'xarvis_extract', 'xarvis_status', 'xarvis_run_local_task'];

/** Tools in CDP mode: the extension mode tools (same arguments), plus navigate and tabs. */
export function cdpTools(base) {
  const by = Object.fromEntries(base.map((t) => [t.name, t]));
  const tab = { type: 'string', description: 'Substring of the tab URL. Default: the tab used last.' };
  return [
    { name: 'xarvis_navigate', description: 'Open a URL (http, https or file) in the Xarvis browser tab, or in a new tab with newTab: true. Waits for the page to load. Ids from earlier snapshots of that tab are void afterwards.',
      inputSchema: { type: 'object', properties: { url: { type: 'string' }, tab, newTab: { type: 'boolean' } }, required: ['url'], additionalProperties: false } },
    { name: 'xarvis_tabs', description: 'List the tabs of the Xarvis browser: URL and title.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    by.xarvis_snapshot,
    { ...by.xarvis_act, description: 'Run one action on the tab, checked against its latest snapshot. action is a contract v1 object: {"thought","action":"click|fill|select|check|scroll|extract|ask_user|done","target":"e12"|null,"value","requires_approval"}. A destructive step (submit, pay, delete, send, post, ...) is shown to the human as an approval prompt through your MCP client and runs only if they approve; if the client cannot show prompts it is refused. To upload, fill an input[type=file] with the path of the file; the human approves that too. This tool cannot approve anything.' },
    by.xarvis_extract,
    { ...by.xarvis_status, description: 'Browser, tab and mode status. In CDP mode there is no local model yet (load and unload say so).' },
    { ...by.xarvis_run_local_task, description: 'Needs the local model, which runs in the Xarvis extension: available in extension mode (xarvis-mcp --mode extension). In CDP mode it returns an error.' },
  ];
}

export const CDP_INSTRUCTIONS = 'Xarvis drives a browser with compact, goal aware text snapshots: call xarvis_navigate, then xarvis_snapshot with a goal (what you are about to do), then xarvis_act with an id from that snapshot. Ids are valid for the latest snapshot only. Destructive steps (submit, pay, delete, send) and Intent Firewall escalations (read-only goals or page-commanded controls) are shown to the human as an approval prompt and run only if approved.';
/** What serveMcp needs for a CDP driver: its tools, instructions and calls. */
export const cdpServer = (driver, base) => ({ tools: cdpTools(base), instructions: CDP_INSTRUCTIONS, callTool: driver.callTool });

/** The approval prompt: what the side panel card shows (label, shown text when it differs, row, page, firewall reason). */
export function approvalMessage(a, card, file) {
  if (file) {
    const lines = [`Xarvis needs your approval to upload a file to ${clip(card.url, 120)}`, `File: "${clip(file.name, 80)}" (${sizeText(file.size)})`, `From: ${clip(file.path, 300)}`, `Into: "${clip(card.label, 80)}"`];
    lines.push('The page can read the whole file once you approve. Approve only if you asked for this.');
    return lines.join('\n');
  }
  const hasFirewall = Array.isArray(card.firewall?.layers) && card.firewall.layers.length > 0;
  const header = card.destructive
    ? `Xarvis needs your approval for a destructive step on ${clip(card.url, 120)}`
    : hasFirewall
      ? `Xarvis Intent Firewall needs your approval for a step on ${clip(card.url, 120)}`
      : `Xarvis needs your approval for a step on ${clip(card.url, 120)}`;
  const lines = [header];
  const val = a.value && a.action !== 'click' ? ` with "${clip(a.value, 60)}"` : '';
  lines.push(`Action: ${a.action}${val} on "${clip(card.label, 80)}"`);
  if (card.option && norm(card.option) !== norm(card.label)) lines.push(`The page shows it as: "${clip(card.option, 80)}"`);
  if (card.ctx) lines.push(`In: "${clip(card.ctx, 100)}"`);
  if (hasFirewall) lines.push(...firewallReasonLines(card.firewall.layers, card.firewall.directive));
  lines.push('Approve only if you asked for this. Approving runs this one step once.');
  return lines.join('\n');
}
export const APPROVAL_SCHEMA = { type: 'object', properties: { approve: { type: 'boolean', title: 'Approve this step', description: 'true runs it once; false or no answer refuses it' } }, required: ['approve'] };

export async function createCdpDriver({ executablePath, headless = false, userDataDir, cdpUrl, viewport = { width: 1280, height: 800 }, loopbackOnly = false, uploadDirs = [], firewall = 'balanced', readOnly = false, log = () => {} } = {}) {
  if (!FIREWALL_MODES.includes(firewall)) throw Error(`unknown firewall mode "${firewall}" (${FIREWALL_MODES.join(', ')})`);
  if (readOnly && firewall === 'off') throw Error('readOnly cannot be combined with firewall "off"');
  const effectiveFirewall = readOnly ? 'read-only' : firewall;
  const roots = uploadRoots(uploadDirs);
  const { chromium } = await import('playwright-core');
  const RECORDER = pageAsset('recorder.js');
  const BUNDLE = pageAsset('content.js');
  let context, browser, profile = null, ownProfile = false;
  const dropProfile = () => { if (ownProfile && profile) try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch { /* best effort */ } };
  if (cdpUrl) {
    const u = new URL(cdpUrl);
    if (!LOOPBACK.has(u.hostname)) throw Error(`--cdp-url must be a loopback address (127.0.0.1, localhost, ::1), not ${u.hostname}`);
    browser = await chromium.connectOverCDP(cdpUrl);
    context = browser.contexts()[0] ?? await browser.newContext({ viewport });
  } else {
    const exe = await findBrowser(executablePath);
    if (!exe) throw Object.assign(Error(NO_BROWSER), { code: 'NO_BROWSER' });
    if (userDataDir) profile = userDataDir;
    else {
      profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xarvis-mcp-'));
      ownProfile = true;
      process.once('exit', dropProfile);
      // Secure DNS off in the throwaway profile, so lookups use the system resolver instead of probing a DoH host.
      fs.writeFileSync(path.join(profile, 'Local State'), JSON.stringify({ dns_over_https: { mode: 'off' } }));
    }
    try {
      context = await chromium.launchPersistentContext(profile, { executablePath: exe, headless, viewport, args: QUIET_ARGS });
    } catch (e) {
      dropProfile();
      throw e;
    }
    browser = context.browser();
  }
  try {
    return await setup();
  } catch (e) {
    try { if (cdpUrl) await browser?.close(); else await context.close(); } catch { /* already gone */ }
    dropProfile();
    throw e;
  }

  async function setup() {
    const version = browser?.version?.() ?? 'unknown';
    await context.addInitScript({ content: RECORDER });

    // Every request the browser makes, split by loopback; with loopbackOnly the rest are refused before they leave.
    const net = { total: 0, nonLoopback: 0, blocked: [] };
    context.on('request', (r) => { net.total++; if (!isLoopbackUrl(r.url())) net.nonLoopback++; });
    if (loopbackOnly) {
      await context.route('**/*', (route) => {
        const u = route.request().url();
        if (isLoopbackUrl(u)) return route.continue();
        if (net.blocked.length < 50) net.blocked.push(clip(u, 120));
        return route.abort('blockedbyclient');
      });
    }

    const state = new Map(); // page -> { cdp, frameId, ctxId }
    const docAnalyses = new WeakMap(); // page -> { url, analysis } (accumulated per document, cleared on navigation)
    const session = {
      readOnlyForced: effectiveFirewall === 'read-only',
      readOnlyLocked: effectiveFirewall === 'read-only',
      goal: '',
    };
    let current = null;
    /** The snapshot the agent holds: its page, ids, token, text, goal and accumulated firewall analysis. */
    let snap = null;
    const audit = [];

    /** One CDP session per page. Callers that arrive while it is being set up share the same setup. */
    function attach(page) {
      if (!state.has(page)) {
        const p = attachNow(page);
        state.set(page, p);
        p.catch(() => { if (state.get(page) === p) state.delete(page); });
      }
      return state.get(page);
    }
    async function attachNow(page) {
      const cdp = await context.newCDPSession(page);
      const st = { cdp, frameId: null, ctxId: null, waiters: new Set() };
      // The newest xarvis world of the main frame wins: a new document's world can be announced before the old one is
      // reported destroyed.
      cdp.on('Runtime.executionContextCreated', ({ context: c }) => {
        if (c.name !== WORLD || st.frameId === null || c.auxData?.frameId !== st.frameId) return;
        st.ctxId = c.id;
        for (const w of st.waiters) w();
        st.waiters.clear();
      });
      cdp.on('Runtime.executionContextDestroyed', ({ executionContextId }) => { if (executionContextId === st.ctxId) st.ctxId = null; });
      cdp.on('Runtime.executionContextsCleared', () => { st.ctxId = null; });
      await cdp.send('Page.enable');
      st.frameId = (await cdp.send('Page.getFrameTree')).frameTree.frame.id;
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: BUNDLE, worldName: WORLD });
      await cdp.send('Runtime.enable');
      page.on('close', () => { state.delete(page); docAnalyses.delete(page); if (current === page) current = null; if (snap?.page === page) snap = null; });
      page.on('framenavigated', (f) => {
        if (f === page.mainFrame()) {
          if (snap?.page === page) snap = null;
          const prev = docAnalyses.get(page);
          if (prev && prev.docKey !== docUrlKey(page.url())) docAnalyses.delete(page);
        }
      });
      return st;
    }
    context.on('page', (p) => { attach(p).catch((e) => log(`attach failed: ${e.message}`)); });
    for (const p of context.pages()) await attach(p);

    /** The isolated world of the page's current document, created and loaded if the page predates the driver. */
    async function world(page) {
      const st = await attach(page);
      if (st.ctxId !== null) return st;
      await new Promise((r) => { const t = setTimeout(r, 500); st.waiters.add(() => { clearTimeout(t); r(); }); });
      if (st.ctxId !== null) return st;
      const { executionContextId } = await st.cdp.send('Page.createIsolatedWorld', { frameId: st.frameId, worldName: WORLD });
      if (st.ctxId === null) st.ctxId = executionContextId;
      const r = await st.cdp.send('Runtime.evaluate', { expression: BUNDLE, contextId: st.ctxId });
      if (r.exceptionDetails) throw Error(`page bundle failed to load: ${r.exceptionDetails.text}`);
      return st;
    }

    async function call(page, msg) {
      const st = await world(page);
      const r = await st.cdp.send('Runtime.evaluate', { expression: `globalThis.__xarvis(${JSON.stringify(msg)})`, contextId: st.ctxId, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description?.split('\n')[0] ?? r.exceptionDetails.text);
      return r.result?.value;
    }

    // Page work runs one call at a time, as in the extension: a second call while one runs is refused, not queued, so a
    // snapshot cannot remap ids while an approval prompt for the last ones is open.
    let busy = null, prompting = false;
    async function exclusive(what, fn) {
      if (prompting) throw Error('an approval is pending (the MCP client is showing the prompt); wait for it');
      if (busy) throw Error(`a ${busy} is in progress; try again when it is done`);
      busy = what;
      try { return await fn(); } finally { busy = null; }
    }

    const web = (p) => !p.isClosed();
    async function pick(tab) {
      const pages = context.pages().filter(web);
      if (tab) {
        const p = pages.find((x) => x.url().includes(tab));
        if (!p) throw Error(`no open tab matches "${tab}"`);
        return p;
      }
      if (current && !current.isClosed()) return current;
      return pages[pages.length - 1] ?? await context.newPage();
    }
    const tabInfo = async (p, i) => ({ tab: i, url: p.url(), title: await p.title().catch(() => '') , current: p === current });

    async function snapshotOf(page, goal, maxTokens, elicit) {
      await page.waitForLoadState('load', { timeout: 15_000 }).catch(() => {});
      let r;
      for (let i = 0; i < 2; i++) {
        try { r = await call(page, { to: 'content', type: 'snapshot', goal, maxTokens }); break; } catch (e) {
          if (i || !/context|navigat|destroyed/i.test(e.message)) throw e;
          await page.waitForLoadState('load', { timeout: 15_000 }).catch(() => {});
        }
      }
      if (!r?.ok) throw Error(r?.detail ?? 'snapshot failed');
      const curUrl = page.url();
      const wrappedElicit = elicit ? async (params) => {
        prompting = true;
        try { return await elicit(params); } finally { prompting = false; }
      } : undefined;
      if (effectiveFirewall !== 'off') {
        await updateSessionGoal(session, goal, curUrl, wrappedElicit);
      } else if (typeof goal === 'string' && goal.trim()) {
        session.goal = goal.trim();
      }
      let pageAnalysis = null;
      if (effectiveFirewall !== 'off') {
        const fresh = analyzeUntrustedPage(r.text ?? '');
        const docKey = docUrlKey(curUrl);
        const prevDoc = docAnalyses.get(page);
        pageAnalysis = (prevDoc && prevDoc.docKey === docKey) ? mergePageAnalyses(prevDoc.analysis, fresh) : fresh;
        docAnalyses.set(page, { docKey, analysis: pageAnalysis });
      }
      snap = { page, index: r.index, gen: r.gen, text: r.text ?? '', goal: session.goal, pageAnalysis };
      return r;
    }

    async function act(raw, tab, elicit) {
      const page = await pick(tab);
      current = page;
      let refusal = null;
      let asked = false;
      /** The file the prompt showed. Only that one, unchanged, is uploaded. */
      let shownFile = null;
      const currentSnap = snap?.page === page ? snap : null;
      const index = currentSnap ? currentSnap.index : null;
      const isUpload = (a) => a.action === 'fill' && !!index?.[a.target]?.file;
      const { result, consumed } = await actWithGate(raw, currentSnap, {
        url: async () => page.url(),
        snapshot: async () => { const r = await snapshotOf(page); return { index: r.index, gen: r.gen }; },
        fileRefusal: (p) => checkUpload(p, roots).error ?? null,
        firewallCheck: effectiveFirewall === 'off' ? undefined : (a, entry) => {
          const analysis = currentSnap?.pageAnalysis ?? docAnalyses.get(page)?.analysis ?? null;
          const evalRes = evaluateAction({
            goal: session.goal,
            action: a,
            target: entry ?? null,
            pageText: currentSnap?.text ?? '',
            pageAnalysis: analysis,
            options: { mode: effectiveFirewall },
          });
          const layers = [...evalRes.triggeredLayers];
          const reasons = [...evalRes.reasons];
          const actName = String(a?.action ?? '').toLowerCase();
          if (session.readOnlyLocked && STATE_CHANGING_ACTIONS.has(actName) && !layers.includes('L1_READ_ONLY_LOCK')) {
            layers.unshift('L1_READ_ONLY_LOCK');
            reasons.unshift(session.readOnlyForced ? 'forced_read_only_mode' : 'sticky_read_only_lock');
          }
          const nonL3 = layers.filter((l) => l !== 'L3_DESTRUCTIVE_GATE');
          if (nonL3.length === 0) return null;
          return {
            escalate: true,
            layers,
            reasons,
            directive: evalRes.matchedDirectives[0]?.clause,
          };
        },
        execute: async (a, approved, card, gen) => {
          const url0 = page.url();
          // The page the human approved on, or nothing: an app can change route under the same DOM nodes.
          if (approved && card?.url !== undefined && url0 !== card.url) return { ok: false, detail: `the page changed since the approval (${url0}); not run` };
          try {
            const r = (await call(page, { to: 'content', type: 'execute', action: a, approved, approvedLabel: approved ? card?.label : undefined, approvedOption: approved ? card?.option : undefined, approvedCtx: approved ? card?.ctx : undefined, approvedDestructive: approved ? card?.destructive : undefined, approvedShown: approved ? card?.shown : undefined, approvedUrl: approved ? card?.url : undefined, gen })) ?? { ok: false, detail: 'no reply from the page' };
            return r.fileInput ? await upload(page, a, approved ? shownFile : null, gen) : r;
          } catch (e) {
            // A click that navigates tears down the isolated world before it can answer.
            await sleep(300);
            if (page.url() !== url0) return { ok: true, detail: 'navigated' };
            return { ok: false, detail: `page error: ${e.message}` };
          }
        },
        requestApproval: async (a, card) => {
          asked = true;
          const entry = { at: new Date().toISOString(), action: a.action, target: a.target, label: clip(card.label, 80), url: clip(card.url, 160), ...(card.firewall?.layers ? { firewallLayers: card.firewall.layers } : {}) };
          if (!elicit) { refusal = 'no-elicitation'; audit.push({ ...entry, answer: 'refused: client cannot ask' }); log(`refused ${a.action} on "${clip(card.label, 60)}"${card.firewall?.layers ? ` [${card.firewall.layers.join(',')}]` : ''}: the MCP client cannot show approval prompts`); return false; }
          if (isUpload(a)) {
            shownFile = checkUpload(a.value, roots);
            if (shownFile.error) { shownFile = null; refusal = 'file'; return false; }
            entry.file = shownFile.path;
          }
          prompting = true;
          let res;
          try { res = await elicit({ message: approvalMessage(a, card, shownFile), requestedSchema: APPROVAL_SCHEMA }); } finally { prompting = false; }
          const ok = res?.action === 'accept' && res?.content?.approve === true;
          refusal = ok ? null : (res?.action === 'accept' ? 'declined' : (res?.action ?? 'cancel'));
          audit.push({ ...entry, answer: ok ? 'approved' : refusal, reason: res?.reason });
          log(`${ok ? 'approved' : 'not approved'}: ${a.action} on "${clip(card.label, 60)}"${card.firewall?.layers ? ` [${card.firewall.layers.join(',')}]` : ''}`);
          return ok;
        },
      });
      if (consumed) snap = null;
      if (effectiveFirewall !== 'off') {
        const extText = extractResultToText(result);
        if (extText) {
          const docKey = docUrlKey(page.url());
          const prevDoc = docAnalyses.get(page);
          const merged = mergePageAnalyses(prevDoc && prevDoc.docKey === docKey ? prevDoc.analysis : null, analyzeUntrustedPage(extText));
          docAnalyses.set(page, { docKey, analysis: merged });
          if (snap?.page === page) snap.pageAnalysis = merged;
        }
      }
      if (asked) result.approvalVia = 'elicitation';
      if (result.rejected) {
        const fwTag = result.firewallBlocked && Array.isArray(result.triggeredLayers) ? ` (Xarvis Intent Firewall: ${result.triggeredLayers.join(', ')})` : '';
        if (refusal === 'no-elicitation') {
          result.approvalVia = 'none';
          result.detail = `refused${fwTag}: this step needs a human approval and this MCP client cannot show approval prompts (it did not declare the elicitation capability); nothing was run`;
        } else if (refusal === 'file') result.detail = 'the file changed or went away; nothing was uploaded';
        else if (refusal === 'cancel') result.detail = `not approved${fwTag} (the prompt was cancelled, timed out or the client went away); nothing was run`;
        else if (fwTag) result.detail = `rejected by user${fwTag}; nothing was run`;
      }
      return result;
    }

    /** Put the approved file in the input. shown is what the human saw; without it, or if the file changed since, nothing happens. */
    async function upload(page, a, shown, gen) {
      if (!shown) return { ok: false, detail: 'an upload needs a human approval; nothing was uploaded' };
      if (!sameFile(shown, checkUpload(shown.path, roots))) return { ok: false, detail: 'the file changed since the approval; nothing was uploaded' };
      const st = await world(page);
      const h = await st.cdp.send('Runtime.evaluate', { expression: `globalThis.__xarvisFileInput(${JSON.stringify(gen)}, ${JSON.stringify(a.target)})`, contextId: st.ctxId });
      const objectId = h.result?.objectId;
      if (!objectId) return { ok: false, detail: `target ${a.target} is no longer that file input; take a new snapshot` };
      await st.cdp.send('DOM.setFileInputFiles', { files: [shown.path], objectId });
      const has = await st.cdp.send('Runtime.callFunctionOn', { objectId, functionDeclaration: 'function () { return Array.from(this.files ?? [], (f) => f.name); }', returnByValue: true }).catch(() => null);
      const names = has?.result?.value ?? [];
      return { ok: true, detail: names.includes(shown.name) ? `file "${clip(shown.name, 80)}" is in the input` : `file "${clip(shown.name, 80)}" was given to the page, which has cleared the input since (some pages do that when they upload at once)` };
    }

    async function navigate({ url, tab, newTab }) {
      let u;
      try { u = new URL(String(url)); } catch { throw Error(`not a URL: ${url}`); }
      if (!['http:', 'https:', 'file:'].includes(u.protocol)) throw Error(`only http, https and file URLs open here, not ${u.protocol}`);
      if (loopbackOnly && !isLoopbackUrl(u.href)) throw Error(`--loopback-only: ${u.hostname} is not a loopback address`);
      const page = newTab ? await context.newPage() : await pick(tab);
      current = page;
      if (snap?.page === page) snap = null;
      docAnalyses.delete(page);
      const res = await page.goto(u.href, { waitUntil: 'load', timeout: 30_000 });
      return { url: page.url(), title: await page.title().catch(() => ''), status: res?.status() ?? null };
    }

    const NO_MODEL = 'the local model runs in the Xarvis extension: use xarvis-mcp --mode extension for xarvis_run_local_task (CDP mode gets it in a later step)';

    async function callTool(name, args = {}, { elicit } = {}) {
      switch (name) {
        case 'xarvis_navigate': return exclusive('navigation', () => navigate(args));
        case 'xarvis_tabs': return { tabs: await Promise.all(context.pages().filter(web).map(tabInfo)) };
        case 'xarvis_snapshot': return exclusive('snapshot', async () => {
          const page = await pick(args.tab);
          current = page;
          const goal = typeof args.goal === 'string' && args.goal.trim() ? args.goal : undefined;
          const r = await snapshotOf(page, goal, typeof args.maxTokens === 'number' ? args.maxTokens : undefined, elicit);
          return { url: page.url(), tab: context.pages().indexOf(page), text: r.text, elements: r.elements, omitted: r.omitted, chars: r.chars, tokens: r.tokens, ranked: !!goal };
        });
        case 'xarvis_act': return exclusive('action', () => act(args.action, args.tab, elicit));
        case 'xarvis_extract': return exclusive('action', async () => {
          const page = await pick(args.tab);
          const res = await act({ thought: 'Extract the table.', action: 'extract', target: typeof args.target === 'string' ? args.target : null, value: '', requires_approval: false }, args.tab, elicit);
          if (effectiveFirewall !== 'off') {
            const extText = extractResultToText(res);
            if (extText) {
              const docKey = docUrlKey(page.url());
              const prevDoc = docAnalyses.get(page);
              const merged = mergePageAnalyses(prevDoc && prevDoc.docKey === docKey ? prevDoc.analysis : null, analyzeUntrustedPage(extText));
              docAnalyses.set(page, { docKey, analysis: merged });
              if (snap?.page === page) snap.pageAnalysis = merged;
            }
          }
          return res;
        });
        case 'xarvis_status': {
          if (args.load || args.unload) throw Error(NO_MODEL);
          return { mode: 'cdp', firewall: effectiveFirewall, readOnly: session.readOnlyLocked, readOnlyForced: session.readOnlyForced, browser: version, headless, profile: ownProfile ? 'temporary (deleted on exit)' : (profile ?? 'attached over --cdp-url'), loopbackOnly,
            requests: { total: net.total, nonLoopback: net.nonLoopback, blocked: net.blocked.length }, approvals: audit.slice(-20),
            tabs: await Promise.all(context.pages().filter(web).map(tabInfo)), model: NO_MODEL };
        }
        case 'xarvis_run_local_task': throw Error(NO_MODEL);
        default: throw Error(`unknown tool ${name}`);
      }
    }

    async function close() {
      try { if (cdpUrl) await browser?.close(); else await context.close(); } catch { /* already closed */ }
      dropProfile();
      process.removeListener('exit', dropProfile);
      return { profileDeleted: ownProfile ? !fs.existsSync(profile) : null };
    }

    return { mode: 'cdp', callTool, close, net, audit, context, version, profile: () => profile, call, pages: () => context.pages() };
  }
}
