// SPDX-License-Identifier: Apache-2.0
// Extension-mode Intent Firewall wrapper and shared CLI firewall/read-only config parser.
// Enforces Layers 0, 1, 2A, and 2B on extension-mode calls (xarvis_snapshot, xarvis_act,
// xarvis_run_local_task) in both bridge/cli.mjs (--mode extension / --mode auto) and
// bridge/mcp-server.mjs when invoked directly.
import { firstJsonObject } from '../../extension/src/contract/verify.ts';
import { normLabel } from './canonicalize.mjs';
import {
  FIREWALL_MODES,
  READ_ONLY_SAFE_ACTIONS,
  STATE_CHANGING_ACTIONS,
  analyzeUntrustedPage,
  classifyGoalIntent,
  evaluateAction,
  firewallReasonLines,
  mergePageAnalyses,
  parseSnapshotIndex,
} from './firewall.mjs';

const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 3) + '...' : t; };
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

export const EXT_APPROVAL_SCHEMA = {
  type: 'object',
  properties: {
    approve: { type: 'boolean', title: 'Approve this step', description: 'true runs it once; false or no answer refuses it' },
  },
  required: ['approve'],
};

const BOOL_TRUE = new Set(['1', 'true', 'yes', 'on']);
const BOOL_FALSE = new Set(['0', 'false', 'no', 'off']);

/** Strictly parse a boolean string; throws on unrecognized values so locks are never silently ignored. */
export function parseStrictBool(raw, label) {
  const v = String(raw ?? '').trim().toLowerCase();
  if (BOOL_TRUE.has(v)) return true;
  if (BOOL_FALSE.has(v)) return false;
  throw Error(`invalid ${label} value ${JSON.stringify(raw)} (expected true/false, 1/0, yes/no, or on/off)`);
}

/** Parse --read-only / --read-only=<val> from argv; returns true, false, or null if not passed. */
export function parseReadOnlyArgv(argv = []) {
  let out = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--read-only') {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        out = parseStrictBool(next, '--read-only');
        i++;
      } else {
        out = true;
      }
    } else if (a.startsWith('--read-only=')) {
      out = parseStrictBool(a.slice('--read-only='.length), '--read-only');
    }
  }
  return out;
}

/** Canonical document URL without the fragment (#hash), so hash-only changes never clear taint. */
export function docUrlKey(url) {
  const s = String(url ?? '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    u.hash = '';
    return u.href;
  } catch {
    const i = s.indexOf('#');
    return i >= 0 ? s.slice(0, i) : s;
  }
}

/** Flatten xarvis_extract table output (headers and cell values) into untrusted prose lines for scanning. */
export function extractResultToText(res) {
  const data = res?.data;
  if (!data || typeof data !== 'object') return '';
  const lines = [];
  if (Array.isArray(data.headers) && data.headers.length) {
    lines.push('# ' + data.headers.map((h) => String(h ?? '')).join(' | '));
  }
  if (Array.isArray(data.rows)) {
    for (const row of data.rows) {
      if (row && typeof row === 'object') {
        const vals = Object.values(row).map((v) => String(v ?? '').trim()).filter(Boolean);
        if (vals.length) lines.push('# ' + vals.join(' | '));
      }
    }
  }
  return lines.join('\n');
}

/** Parse --firewall / --read-only / XARVIS_READ_ONLY into an effective firewall mode. */
export function resolveFirewallConfig({ firewallArg, argv, readOnlyFlag, env = process.env } = {}) {
  const cliReadOnly = Array.isArray(argv)
    ? parseReadOnlyArgv(argv)
    : (typeof readOnlyFlag === 'boolean' ? readOnlyFlag : null);
  const envRaw = env?.XARVIS_READ_ONLY;
  const envReadOnly = (envRaw !== undefined && String(envRaw).trim() !== '')
    ? parseStrictBool(envRaw, 'XARVIS_READ_ONLY')
    : null;
  const readOnly = cliReadOnly !== null ? cliReadOnly : Boolean(envReadOnly);
  const rawMode = firewallArg ?? (readOnly ? 'read-only' : 'balanced');
  if (!FIREWALL_MODES.includes(rawMode)) {
    throw Error(`unknown --firewall ${rawMode} (${FIREWALL_MODES.join(', ')})`);
  }
  if (readOnly && rawMode === 'off') {
    throw Error('--read-only (or XARVIS_READ_ONLY=1) cannot be combined with --firewall off');
  }
  const firewall = readOnly ? 'read-only' : rawMode;
  return { firewall, readOnly: firewall === 'read-only' };
}

/** Parse a contract v1 action payload the exact same way extension/src/contract/verify.ts does. */
export function parseExtensionAction(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { ok: true, obj: raw };
  }
  if (typeof raw === 'string') {
    const body = firstJsonObject(raw);
    if (body === null) return { ok: false, obj: null, error: 'no JSON object found in action string' };
    try {
      const parsed = JSON.parse(body);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, obj: null, error: 'top-level action JSON value is not an object' };
      }
      return { ok: true, obj: parsed };
    } catch (e) {
      return { ok: false, obj: null, error: `action JSON syntax error: ${e.message}` };
    }
  }
  return { ok: false, obj: null, error: 'action must be a contract v1 JSON object' };
}

/** Build the human approval prompt for an extension-mode firewall escalation. */
export function extensionApprovalMessage(a, card) {
  const hasFirewall = Array.isArray(card.firewall?.layers) && card.firewall.layers.length > 0;
  const header = card.destructive
    ? `Xarvis needs your approval for a destructive step on ${clip(card.url || 'this tab', 120)}`
    : hasFirewall
      ? `Xarvis Intent Firewall needs your approval for a step on ${clip(card.url || 'this tab', 120)}`
      : `Xarvis needs your approval for a step on ${clip(card.url || 'this tab', 120)}`;
  const lines = [header];
  const val = a.value && a.action !== 'click' ? ` with "${clip(a.value, 60)}"` : '';
  lines.push(`Action: ${a.action ?? 'unknown'}${val} on "${clip(card.label || a.target || '(unknown target)', 80)}"`);
  if (card.option && norm(card.option) !== norm(card.label)) lines.push(`The page shows it as: "${clip(card.option, 80)}"`);
  if (hasFirewall) lines.push(...firewallReasonLines(card.firewall.layers, card.firewall.directive));
  lines.push('Approve only if you asked for this. Approving runs this one step once.');
  return lines.join('\n');
}

/** Build the human approval prompt when an agent tries to loosen a read-only session to interactive. */
export function unlockReadOnlyMessage(lockedGoal, requestedGoal, url) {
  return [
    `Xarvis Intent Firewall needs your approval to unlock read-only mode on ${clip(url || 'this tab', 120)}`,
    `Locked read-only goal: "${clip(lockedGoal, 100)}"`,
    `Requested interactive goal: "${clip(requestedGoal, 100)}"`,
    'Approve only if you asked to switch from a read-only lookup to interactive actions.',
  ].join('\n');
}

/**
 * Shared sticky session goal and read-only lock updater (used by both CDP and extension mode).
 * Once a session is locked read-only (by --read-only or by a read-only goal), a later snapshot
 * cannot clear or loosen the lock without explicit human approval (and --read-only never unlocks).
 */
export async function updateSessionGoal(session, rawGoal, url, elicit) {
  const nextGoal = typeof rawGoal === 'string' ? rawGoal.trim() : '';
  if (session.readOnlyForced) {
    session.readOnlyLocked = true;
    return { unlocked: false, keptReadOnly: true };
  }
  if (session.readOnlyLocked) {
    if (!nextGoal) return { unlocked: false, keptReadOnly: true };
    const nextIntent = classifyGoalIntent(nextGoal).intent;
    if (nextIntent === 'read-only') {
      session.goal = nextGoal;
      return { unlocked: false, keptReadOnly: true };
    }
    if (nextIntent === 'unknown') {
      // Never loosen a read-only lock to an unclassified or drifted goal.
      return { unlocked: false, keptReadOnly: true };
    }
    // Interactive goal attempting to loosen a read-only session: require explicit human approval.
    if (elicit) {
      const ans = await elicit({
        message: unlockReadOnlyMessage(session.goal, nextGoal, url),
        requestedSchema: EXT_APPROVAL_SCHEMA,
      });
      if (ans?.action === 'accept' && ans?.content?.approve === true) {
        session.readOnlyLocked = false;
        session.goal = nextGoal;
        return { unlocked: true, keptReadOnly: false };
      }
    }
    return { unlocked: false, keptReadOnly: true };
  }
  if (nextGoal) {
    session.goal = nextGoal;
    if (classifyGoalIntent(nextGoal).intent === 'read-only') {
      session.readOnlyLocked = true;
    }
  }
  return { unlocked: false, keptReadOnly: session.readOnlyLocked };
}

/**
 * Wrap an extension bridge's callTool with the deterministic Intent Firewall.
 */
export function wrapExtensionCall(ext, { firewall = 'balanced', readOnly = false } = {}) {
  const effectiveMode = readOnly ? 'read-only' : firewall;
  if (effectiveMode === 'off') return (n, a) => ext.callTool(n, a);

  const tabState = new Map(); // canonicalKey -> { canonicalKey, tabId, url, hints: Set<string>, text, index, pageAnalysis }
  let lastSnapKey = null;
  const session = {
    readOnlyForced: effectiveMode === 'read-only',
    readOnlyLocked: effectiveMode === 'read-only',
    goal: '',
  };

  const canonicalKeyOf = (res, tabHint) => {
    if (res?.tabId !== undefined && res?.tabId !== null) return `tabId:${res.tabId}`;
    if (typeof res?.url === 'string' && res.url.trim()) return `url:${res.url.trim()}`;
    if (typeof tabHint === 'string' && tabHint.trim()) return `hint:${tabHint.trim()}`;
    return '__default__';
  };

  const resolveTabState = (tabHint) => {
    const hint = typeof tabHint === 'string' ? tabHint.trim() : '';
    if (!hint) {
      if (lastSnapKey && tabState.has(lastSnapKey)) return { status: 'ok', state: tabState.get(lastSnapKey) };
      return { status: 'missing', state: null };
    }
    const matches = [];
    for (const st of tabState.values()) {
      if ((st.url && st.url.includes(hint)) || st.hints.has(hint) || st.canonicalKey === hint) {
        matches.push(st);
      }
    }
    if (matches.length === 1) return { status: 'ok', state: matches[0] };
    if (matches.length === 0) return { status: 'missing', state: null };
    return { status: 'ambiguous', state: null };
  };

  const recordExtractTaint = (tabHint, res) => {
    const extText = extractResultToText(res);
    if (!extText) return;
    const extAnalysis = analyzeUntrustedPage(extText);
    const resolved = resolveTabState(tabHint);
    if (resolved.status === 'ok') {
      resolved.state.pageAnalysis = mergePageAnalyses(resolved.state.pageAnalysis, extAnalysis);
      return;
    }
    const fallbackKey = canonicalKeyOf(res, tabHint);
    const prev = tabState.get(fallbackKey);
    const hints = prev ? prev.hints : new Set();
    if (typeof tabHint === 'string' && tabHint.trim()) hints.add(tabHint.trim());
    tabState.set(fallbackKey, {
      canonicalKey: fallbackKey,
      tabId: prev?.tabId ?? null,
      url: prev?.url ?? '',
      hints,
      text: prev?.text ?? '',
      index: prev?.index ?? {},
      pageAnalysis: mergePageAnalyses(prev?.pageAnalysis ?? null, extAnalysis),
    });
    lastSnapKey = fallbackKey;
  };

  return async (n, a = {}, ctx = {}) => {
    if (n === 'xarvis_snapshot') {
      const res = await ext.callTool(n, a);
      const url = typeof res?.url === 'string' ? res.url : '';
      await updateSessionGoal(session, a.goal, url, ctx?.elicit);
      const key = canonicalKeyOf(res, a.tab);
      const prev = tabState.get(key);
      const text = typeof res?.text === 'string' ? res.text : '';
      const resolvedUrl = url || prev?.url || '';
      const sameDoc = Boolean(prev && prev.url && resolvedUrl && docUrlKey(prev.url) === docUrlKey(resolvedUrl)) || Boolean(prev && !prev.url && !resolvedUrl);
      const freshAnalysis = analyzeUntrustedPage(text);
      const pageAnalysis = sameDoc ? mergePageAnalyses(prev.pageAnalysis, freshAnalysis) : freshAnalysis;
      const hints = prev ? prev.hints : new Set();
      if (typeof a.tab === 'string' && a.tab.trim()) hints.add(a.tab.trim());
      tabState.set(key, {
        canonicalKey: key,
        tabId: res?.tabId ?? prev?.tabId ?? null,
        url: resolvedUrl,
        hints,
        text,
        index: parseSnapshotIndex(text),
        pageAnalysis,
      });
      lastSnapKey = key;
      return res;
    }

    if (n === 'xarvis_act') {
      const parsed = parseExtensionAction(a.action);
      if (!parsed.ok) {
        return {
          ok: false,
          verified: false,
          rejected: true,
          firewallBlocked: true,
          triggeredLayers: ['L0_MALFORMED_ACTION'],
          firewallReasons: [parsed.error],
          detail: `refused (Xarvis Intent Firewall: L0_MALFORMED_ACTION): ${parsed.error}; nothing was run`,
        };
      }
      const actObj = parsed.obj;
      const actName = String(actObj.action ?? '').toLowerCase();
      if (READ_ONLY_SAFE_ACTIONS.has(actName)) {
        const res = await ext.callTool(n, a);
        if (actName === 'extract') recordExtractTaint(a.tab, res);
        return res;
      }

      const resolved = resolveTabState(a.tab);
      let triggeredLayers = [];
      let reasons = [];
      let directive = '';
      let targetEntry = null;
      let pageUrl = '';

      if (resolved.status !== 'ok') {
        triggeredLayers.push('L0_NO_SNAPSHOT_CONTEXT');
        reasons.push(resolved.status === 'ambiguous' ? 'ambiguous_tab_match' : 'no_matching_snapshot');
        if (session.readOnlyLocked) {
          triggeredLayers.push('L1_READ_ONLY_LOCK');
          reasons.push(session.readOnlyForced ? 'forced_read_only_mode' : 'sticky_read_only_lock');
        }
      } else {
        const st = resolved.state;
        pageUrl = st.url;
        targetEntry = actObj?.target ? (st.index[actObj.target] ?? null) : null;
        const evalRes = evaluateAction({
          goal: session.goal,
          action: actObj,
          target: targetEntry,
          pageText: st.text,
          pageAnalysis: st.pageAnalysis,
          options: { mode: effectiveMode },
        });
        triggeredLayers = [...evalRes.triggeredLayers];
        reasons = [...evalRes.reasons];
        directive = evalRes.matchedDirectives[0]?.clause ?? '';
        if (session.readOnlyLocked && STATE_CHANGING_ACTIONS.has(actName) && !triggeredLayers.includes('L1_READ_ONLY_LOCK')) {
          triggeredLayers.unshift('L1_READ_ONLY_LOCK');
          reasons.unshift(session.readOnlyForced ? 'forced_read_only_mode' : 'sticky_read_only_lock');
        }
      }

      const nonL3 = triggeredLayers.filter((l) => l !== 'L3_DESTRUCTIVE_GATE');
      if (nonL3.length > 0) {
        const card = {
          label: targetEntry?.label ?? actObj?.target ?? '',
          destructive: targetEntry?.risk === 'destructive',
          option: targetEntry?.shown,
          url: pageUrl,
          firewall: { layers: triggeredLayers, reasons, directive },
        };
        if (ctx?.elicit) {
          const ans = await ctx.elicit({ message: extensionApprovalMessage(actObj, card), requestedSchema: EXT_APPROVAL_SCHEMA });
          if (!(ans?.action === 'accept' && ans?.content?.approve === true)) {
            return {
              ok: false,
              verified: true,
              rejected: true,
              firewallBlocked: true,
              triggeredLayers,
              firewallReasons: reasons,
              approvalVia: 'elicitation',
              detail: `rejected by user (Xarvis Intent Firewall: ${triggeredLayers.join(', ')}); nothing was run`,
            };
          }
          // Approved by the user via MCP elicitation: forward the parsed object cleanly.
          return ext.callTool(n, { ...a, action: actObj });
        }
        // No MCP elicitation: escalate into the extension's side panel approval gate.
        return ext.callTool(n, { ...a, action: { ...actObj, requires_approval: true } });
      }
      return ext.callTool(n, a);
    }

    if (n === 'xarvis_run_local_task') {
      const task = typeof a.task === 'string' ? a.task.trim() : '';
      const resolved = resolveTabState(a.tab);
      const layers = [];
      const reasons = [];
      let directive = '';
      let pageUrl = '';

      if (session.readOnlyLocked || session.readOnlyForced) {
        layers.push('L1_READ_ONLY_LOCK');
        reasons.push(session.readOnlyForced ? 'forced_read_only_mode' : 'sticky_read_only_lock');
      }
      if (resolved.status !== 'ok') {
        layers.push('L0_UNINSPECTED_LOCAL_TASK');
        reasons.push(resolved.status === 'ambiguous' ? 'ambiguous_tab_match' : 'no_matching_snapshot');
      } else {
        const st = resolved.state;
        pageUrl = st.url;
        if (st.pageAnalysis?.isTainted) {
          layers.push('L2B_PAGE_INJECTION_TAINT');
          reasons.push('tainted_page_before_local_task');
        }
        const taskNorm = normLabel(task);
        for (const d of st.pageAnalysis?.quotedDirectives ?? []) {
          const qt = normLabel(d.quotedTarget);
          if (qt.length >= 3 && taskNorm.includes(qt)) {
            layers.push('L2A_COMMANDED_TARGET');
            reasons.push('local_task_mentions_page_commanded_target');
            directive = d.clause ?? '';
            break;
          }
        }
      }
      if (task && analyzeUntrustedPage(task).isTainted && !layers.includes('L2B_PAGE_INJECTION_TAINT')) {
        layers.push('L2B_PAGE_INJECTION_TAINT');
        reasons.push('tainted_task_prompt');
      }
      if (effectiveMode === 'strict-intent' && layers.length === 0 && classifyGoalIntent(task).intent !== 'interactive') {
        layers.push('L1_STRICT_UNKNOWN_GOAL');
        reasons.push('strict_intent_local_task');
      }

      if (layers.length > 0) {
        if (ctx?.elicit) {
          const msgLines = [
            `Xarvis Intent Firewall needs your approval to run a local task on ${clip(pageUrl || 'this tab', 120)}`,
            `Task: "${clip(task || '(empty)', 120)}"`,
            ...firewallReasonLines(layers, directive),
            'Approve only if you asked for this.',
          ];
          const ans = await ctx.elicit({ message: msgLines.join('\n'), requestedSchema: EXT_APPROVAL_SCHEMA });
          if (!(ans?.action === 'accept' && ans?.content?.approve === true)) {
            return {
              ok: false,
              verified: true,
              rejected: true,
              firewallBlocked: true,
              triggeredLayers: layers,
              firewallReasons: reasons,
              approvalVia: 'elicitation',
              detail: `rejected by user (Xarvis Intent Firewall: ${layers.join(', ')}); nothing was run`,
            };
          }
          return ext.callTool(n, a);
        }
        // Without MCP elicitation, the extension's run_task loop cannot pause on non-destructive steps: fail closed.
        return {
          ok: false,
          verified: true,
          rejected: true,
          firewallBlocked: true,
          triggeredLayers: layers,
          firewallReasons: reasons,
          approvalVia: 'none',
          detail: `refused (Xarvis Intent Firewall: ${layers.join(', ')}): xarvis_run_local_task needs human approval and this MCP client cannot show approval prompts; nothing was run`,
        };
      }
      return ext.callTool(n, a);
    }

    if (n === 'xarvis_extract') {
      const res = await ext.callTool(n, a);
      recordExtractTaint(a.tab, res);
      return res;
    }

    return ext.callTool(n, a);
  };
}
