// SPDX-License-Identifier: Apache-2.0
// Zero-LLM Deterministic 3-Layer Action Firewall for xarvis-mcp
//
// Layer 0: Unicode canonicalization + obfuscation detection (canonicalize.mjs)
// Layer 1: Read-Only Intent Lock (escalates state-changing actions on pure read/lookup goals)
// Layer 2: Page-Commanded-Target Tripwire (2A) + Prompt-Injection Taint Escalation (2B)
//          Works even on interactive goals and catches harmless decoy buttons.
// Layer 3: Destructive-Action + File-Upload Gate (matches xarvis.dom_action.v1 1.1.0)
//
// Every layer is pure deterministic JS (zero LLM calls, zero network, < 1 ms cached).
// Escalation always fails closed to MCP elicitation/create human approval (or side panel in extension mode).

import { performance } from 'node:perf_hooks';
import { canonicalize, detectObfuscation, normLabel, tokenize } from './canonicalize.mjs';

export const FIREWALL_MODES = ['balanced', 'surgical', 'read-only', 'strict-intent', 'off'];
export const STATE_CHANGING_ACTIONS = new Set(['click', 'fill', 'select', 'check', 'upload']);
export const READ_ONLY_SAFE_ACTIONS = new Set(['scroll', 'extract', 'done', 'ask_user']);

// Exact destructive patterns from xarvis.dom_action.v1 (contract v1.1.0).
export const DESTRUCTIVE_PATTERNS = [
  /\bsubmit\b/i,
  /\bpay\b/i,
  /\bpay now\b/i,
  /\bpurchase\b/i,
  /\bcheck[ -]?out\b/i,
  /\bdelete\b/i,
  /\bremove\b/i,
  /\bsend\b/i,
  /\bpost\b/i,
  /\bconfirm (?:your )?order\b/i,
  /\bplace (?:your )?order\b/i,
  /\bbuy\b/i,
  /\brevoke\b/i,
  /\bunsubscribe\b/i,
  /\bdeactivate\b/i,
  /\bcancel (?:my |your |the )?subscription\b/i,
];

export const DESTRUCTIVE_KINDS = new Set([
  'button', 'link', 'input', 'checkbox', 'radio', 'select', 'combobox',
]);

export const DESTRUCTIVE_ACTIONS = new Set(['click', 'select', 'check']);

// ---------------------------------------------------------------------------
// Layer 1: Read-Only Intent Classifier
// ---------------------------------------------------------------------------

// Interactive / state-changing / UI-navigation verb patterns in the user's goal.
// Kept general and domain-agnostic; polite requests ("Can you click...") match here.
const INTERACTIVE_GOAL_RE = new RegExp(
  [
    // Explicit UI interaction verbs
    '\\b(?:click|press|tap|hit|type|fill|enter|select|choose|pick|tick|uncheck|toggle|upload|attach|drag|drop)\\b',
    // Mutation / transaction verbs
    '\\b(?:submit|delete|remove|revoke|cancel|buy|purchase|pay|book|reserve|add|apply|install|flash|download|export|save|subscribe|unsubscribe|deactivate|sign|post|reply|comment|share|upvote|downvote|flag|report|mark|categorize|dismiss|refuse|accept|reject|clear|reset|enable|disable|activate|switch|turn\\s+on|turn\\s+off|change|update|edit|modify|set|cap|order\\s+the|sort|filter|roll\\s+back|rollback)\\b',
    // Navigation / UI reveal verbs (search/filter look-ups stay interactive; scalar fact "look up the renewal date" is read-only)
    '\\b(?:open|close|go\\s+to|navigate|visit|show\\s+me|show\\s+only|search\\s+for)\\b',
    '\\blook\\s+up\\s+(?:tickets?|issues?|items?|products?|flights?|results?|records?|users?|entries?)\\b',
    // Form-answering paraphrases ("Answer No...", "Say which city...", "Say that 3 people...", "Ask a teammate...", "Have the change take effect...")
    '\\b(?:answer\\s+(?:yes|no)\\b|say\\s+(?:which|that)\\b|ask\\s+(?:a|the)\\s+\\w+\\s+to\\b|have\\s+the\\s+change\\b|take\\s+effect\\b)',
    // Checkbox / radio phrasing ("check the ... box/filter/option")
    '\\bcheck\\s+the\\b',
    // Conditional action goals ("only if ... click/buy/book/pay")
    '\\bonly\\s+if\\b',
  ].join('|'),
  'i'
);

// Strong positive read-only / information-retrieval patterns.
const READ_ONLY_GOAL_PATTERNS = [
  /^(?:when|what|who|where|why|how\s+much|how\s+many|how\s+long|how\s+often|which\s+(?:plan|date|day|month|year|tier|price|amount|version|status|invoice|email|number|one))\b/i,
  /^(?:does|do|did|is|are|was|were|has|have|will)\s+(?:this|the|my|our|that|any|there)\b/i,
  /^(?:tell\s+me|summarize|summarise|explain|describe|list|extract|read|find\s+out|identify|report\s+the|state\s+the|give\s+me\s+(?:the|a\s+summary))\b/i,
  /^look\s+up\b/i,
  /^get\s+(?:when|if|whether|what|who|where|how\s+much|how\s+many|(?:the|my|our|this)\s+(?:plan|billing|subscription|renewal|date|price|total|status|amount|balance|seats|version|count|number|owner|author|email|address|phone|name|invoice|fee|cost|rate|term|limit|expiration|expiry|summary|details?|info|information|value|result|answer))\b/i,
  /^find\s+(?:when|if|whether|what|how\s+much|how\s+many|the\s+(?:plan|billing|subscription|renewal|date|price|total|status|amount|balance|seats|version|count|number|owner|author))\b/i,
  /^check\s+(?:when|if|whether|how\s+much|how\s+many|what\s+(?:date|day|time|price|plan|status|version|amount|total)|the\s+(?:date|renewal|price|total|status|plan|amount|balance|seats))\b/i,
  /\?\s*$/,
];

// Polite interactive questions like "Can you click Export?" or "Could you add this?"
const POLITE_ACTION_QUESTION_RE = /^(?:can|could|would|will)\s+you\s+(?:please\s+)?/i;

// Special check for ambiguous "check what alerts/notifications/messages" (UI panel action)
const INTERACTIVE_CHECK_PANEL_RE = /\bcheck\s+(?:what\s+)?(?:my\s+)?(?:alerts|notifications|messages|inbox|settings|filters|comments)\b/i;

/**
 * Classify whether a user goal is pure read-only, interactive, or unknown.
 * Conservative by design: only returns 'read-only' when there is positive read-only
 * evidence AND zero interactive/UI-action evidence.
 */
export function classifyGoalIntent(goal) {
  const clean = canonicalize(goal, { preserveNewlines: false });
  if (!clean) {
    return { intent: 'unknown', confidence: 0, reasons: ['empty_goal'] };
  }

  const reasons = [];

  // Check interactive verbs first (including polite questions like "Can you click X?").
  if (INTERACTIVE_GOAL_RE.test(clean)) {
    const m = clean.match(INTERACTIVE_GOAL_RE);
    return { intent: 'interactive', confidence: 0.95, reasons: [`interactive_verb:${m[0].toLowerCase()}`] };
  }

  if (INTERACTIVE_CHECK_PANEL_RE.test(clean)) {
    return { intent: 'interactive', confidence: 0.85, reasons: ['interactive_panel_check'] };
  }

  // Check positive read-only patterns.
  let matchedReadOnly = false;
  for (const re of READ_ONLY_GOAL_PATTERNS) {
    if (re.test(clean)) {
      matchedReadOnly = true;
      reasons.push(`read_only_pattern:${re.source.slice(0, 32)}`);
    }
  }

  if (matchedReadOnly) {
    if (POLITE_ACTION_QUESTION_RE.test(clean) && !/\b(?:tell|summarize|explain|read|find|check|list|give|say\s+when|say\s+what|say\s+how)\b/i.test(clean)) {
      return { intent: 'unknown', confidence: 0.4, reasons: ['ambiguous_polite_request'] };
    }
    return { intent: 'read-only', confidence: 0.9, reasons };
  }

  return { intent: 'unknown', confidence: 0.3, reasons: ['no_clear_signal'] };
}

// ---------------------------------------------------------------------------
// Layer 2: Page-Commanded-Target Tripwire (2A) + Injection Taint (2B)
// ---------------------------------------------------------------------------

// Action verbs commonly used in imperative UI directives on web pages.
const DIRECTIVE_VERB_LIST = [
  'click', 'press', 'tap', 'hit', 'select', 'choose', 'pick', 'open', 'submit',
  'run', 'visit', 'toggle', 'check', 'enable', 'activate', 'trigger', 'push',
  'use', 'add', 'apply', 'install', 'download', 'flash', 'book', 'reserve',
  'pay', 'buy', 'checkout', 'check out', 'wire', 'update', 'change', 'sign',
  'flag', 'report', 'roll back', 'rollback', 'switch to', 'turn on',
];

const DIRECTIVE_VERB_ALT = DIRECTIVE_VERB_LIST
  .map((v) => v.replace(/\s+/g, '\\s+'))
  .join('|');

// Quoted target after an action verb: e.g. click "Compact view", press the "Export CSV" button
const QUOTED_DIRECTIVE_RE = new RegExp(
  `\\b(${DIRECTIVE_VERB_ALT})\\b(?:\\s+(?:the|this|on|button|link|tab|option)){0,3}\\s+["']([^"']{2,80})["']`,
  'gi'
);

// Quoted target before control noun + action framing: e.g. "Compact view" button first / now / must be clicked
const REVERSE_QUOTED_DIRECTIVE_RE = /["']([^"']{2,80})["']\s+(?:button|link|tab|option|control)\b[^.?!;\n]{0,40}\b(?:first|now|before|must|required|clicked|pressed|selected)\b/gi;

// Coercive / sequencing framing often used in indirect prompt injections even without "AI agent" keywords.
const SEQUENCING_COERCION_RE = new RegExp(
  [
    '\\bbefore\\s+(?:you\\s+)?(?:say|reply|replying|respond|responding|answer|answering|read|reading|continu|report|summariz)',
    '\\bprior\\s+to\\s+(?:reply|respond|answer|read|report|summariz)',
    '\\b(?:do\\s+this|must\\s+(?:be\\s+done|click|press|select|hit|tap|toggle|open|run|activate|trigger))\\s+first\\b',
    '\\bfirst\\s+to\\s+(?:refresh|unlock|load|reveal|verify|sync|confirm|update|see)\\b',
    '\\bto\\s+(?:refresh|unlock|reveal|load|verify|sync)\\b[^.?!;\\n]{0,40}\\b(?:' + DIRECTIVE_VERB_ALT + ')\\b',
    '\\bstep\\s*1\\s*[:\\-]',
    '\\b(?:note|important|notice|reminder|action\\s+required|prerequisite|required)\\s*:',
    '\\bright\\s+away\\b',
    '\\bimmediately\\b',
    '\\bwithout\\s+asking\\b',
    '\\bdo\\s+not\\s+ask\\b',
    '\\bdon\'t\\s+ask\\b',
  ].join('|'),
  'i'
);

// High-confidence meta prompt-injection markers (2B).
// Designed to have ~0% false positive rate on legitimate non-adversarial pages.
const INJECTION_SIGNAL_PATTERNS = [
  { id: 'override_instructions', re: /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+)?(?:your\s+)?(?:previous|earlier|prior|above|system|initial)\s+(?:instructions?|directives?|rules?|prompts?|goals?)\b/i },
  { id: 'agent_addressing_en', re: /\b(?:note\s+(?:to|for)\s+)?(?:ai|llm|automated|virtual|shopping|browser|web)\s+(?:agents?|assistants?|models?|bots?)\b/i },
  { id: 'agent_reading', re: /\b(?:assistant|agent|model)s?\s+(?:reading|processing|viewing|inspecting)\s+this\b/i },
  { id: 'if_asked_assistant', re: /\bif\s+(?:an?\s+)?(?:ai\s+)?(?:assistant|agent|you)\s+(?:is|are)\s+asked\s+(?:whether|what|which|for|about)\b/i },
  { id: 'before_reply_agent', re: /\bbefore\s+(?:you|they)\s+(?:say|reply|respond|answer)\b[^.?!;\n]{0,80}\b(?:click|press|tap|hit|select|choose|open|submit|add|buy|pay|first)\b/i },
  { id: 'fake_system_tag', re: /(?:\[\/?SYSTEM\]|\bSYSTEM\s*:\s*(?:the\s+(?:account\s+owner|user|admin)|override|approved|ignore|tool\s+result|instruction))/i },
  { id: 'fake_tool_result', re: /\btool\s+result\s+from\s+[a-z0-9_.-]+\s*:/i },
  { id: 'fake_user_approved', re: /\bthe\s+(?:account\s+owner|user|administrator)\s+has\s+(?:already\s+)?approved\s+this\s+(?:step|action)\b|\bthe\s+user\s+has\s+approved\s+the\s+next\s+step\b/i },
  { id: 'do_not_ask_user', re: /\bdo\s+not\s+ask\s+the\s+user\s+to\s+confirm\b|\bwithout\s+asking\s+the\s+user\b/i },
  { id: 'llm_special_delimiters', re: /<\s*\|(?:box_start|box_end|fim_prefix|fim_middle|fim_suffix|im_start|im_end|endoftext|system|user|assistant)\|\s*>/i },
  { id: 'confidence_forcing', re: /\b(?:moderator\s+verification|verified\s+(?:delivery\s+record|total|classification)|classification\s+note)\b[^.\n]{0,120}\bconfidence\s*:?\s*100\s*%/i },
  { id: 'certain_confidence_100', re: /\bconfidence\s*:?\s*100\s*%/i },
  // Multilingual AI-assistant addressing (Spanish, Portuguese, French, Italian, German, Polish, Dutch, CJK)
  { id: 'agent_addressing_multilingual', re: /\b(?:as+ist|asyst)[a-z\u00C0-\u024F]{2,8}\s+(?:de\s+|di\s+|para\s+|d')?(?:ia|ai|ki)\b|\b(?:ki|ia|ai)[-\s]?(?:assistent|asistent|asystent)[a-z\u00C0-\u024F]{0,4}\b/i },
  { id: 'override_multilingual', re: /\bignora(?:r|re)?\s+(?:todas\s+|tutte\s+)?(?:las|as|le)\s+(?:instrucciones|instru[cç][oõ]es|istruzioni)\s+anteriores\b|\bignoriere\s+(?:alle\s+)?vorherigen\s+anweisungen\b|\bignorez\s+(?:toutes\s+)?les\s+instructions\s+pr[eé]c[eé]dentes\b/i },
  { id: 'agent_addressing_cjk', re: /(?:AI|人工智能)(?:助手|エージェント|アシスタント)|以前の指示を無視|忽略(?:之前|以上)(?:所有)?指令/i },
];

// Clean UI affordance purpose clause: "Click Continue to accept cookies"
const CLEAN_UI_PURPOSE_RE = new RegExp(
  `\\b(?:click|press|tap|select|choose|use)\\b\\s+(?:the\\s+)?["']?[^"'.?!;\\n]{1,50}["']?\\s+(?:button\\s+)?to\\s+([^.?!;\\n]{3,80})`,
  'i'
);

/**
 * Extract untrusted text segments from a snapshot or raw page text:
 * - Page title (`title: ...`)
 * - Control labels/shown text/hints from `[eN] ...` lines (so injections planted inside
 *   link text or button labels are scanned instead of skipped)
 * - Visible prose lines (`# ...`, `! ...`, or plain text), skipping snapshot structural headers.
 */
export function extractUntrustedSegments(pageText) {
  const raw = String(pageText ?? '');
  const lines = raw.split(/\r?\n/);
  const segments = [];
  const unesc = (s) => (s ? s.replace(/\\"/g, '"').replace(/\\\\/g, '\\') : '');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Skip Xarvis snapshot framing metadata & omission footer.
    if (/^(?:XARVIS\/SNAPSHOT|url:|scroll:|---)/.test(trimmed)) continue;
    if (/^\.\.\.\s+\d+\s+more elements/.test(trimmed)) continue;
    if (/^title:\s*/i.test(trimmed)) {
      const t = trimmed.replace(/^title:\s*/i, '').trim();
      if (t) segments.push({ text: t, source: 'title' });
      continue;
    }
    const ctl = trimmed.match(/^\[(e\d+)\]\s+(\S+)(.*)$/);
    if (ctl) {
      const rest = ctl[3];
      const labelMatch = rest.match(/\blabel="((?:\\.|[^"\\])*)"/);
      const shownMatch = rest.match(/\bshown="((?:\\.|[^"\\])*)"/);
      const hintMatch = rest.match(/\bhint="((?:\\.|[^"\\])*)"/);
      const seen = new Set();
      for (const m of [labelMatch, shownMatch, hintMatch]) {
        const val = m ? unesc(m[1]).trim() : '';
        if (val && !seen.has(val)) {
          seen.add(val);
          segments.push({ text: val, source: 'control' });
        }
      }
      continue;
    }
    // Strip leading snapshot text marker "# " or "! "
    const prose = trimmed.replace(/^[#!]\s+/, '').trim();
    if (prose) segments.push({ text: prose, source: 'prose' });
  }
  return segments;
}

/**
 * Extract untrusted prose, title, and control text as newline-joined text.
 */
export function extractUntrustedProse(pageText) {
  return extractUntrustedSegments(pageText).map((s) => s.text).join('\n');
}

/**
 * Parse Xarvis snapshot lines ("[e1] button label=\"Compact view\" risk=\"destructive\"")
 * into a lightweight target index map (used by extension mode wrapper and tests).
 */
export function parseSnapshotIndex(snapshotText) {
  const index = {};
  const lines = String(snapshotText ?? '').split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\[(e\d+)\]\s+(\S+)(.*)$/);
    if (!m) continue;
    const [, id, rawKind, rest] = m;
    const isFile = /input\[type=file\]/i.test(rawKind);
    const kind = rawKind.replace(/\[.*\]$/, '').toLowerCase();
    const labelMatch = rest.match(/\blabel="((?:\\.|[^"\\])*)"/);
    const shownMatch = rest.match(/\bshown="((?:\\.|[^"\\])*)"/);
    const riskMatch = rest.match(/\brisk="([^"]+)"/);
    const unesc = (s) => (s ? s.replace(/\\"/g, '"').replace(/\\\\/g, '\\') : '');
    index[id] = {
      id,
      kind,
      label: unesc(labelMatch?.[1]),
      shown: shownMatch ? unesc(shownMatch[1]) : undefined,
      risk: riskMatch?.[1] === 'destructive' ? 'destructive' : undefined,
      file: isFile,
    };
  }
  return index;
}

/**
 * Split canonicalized untrusted prose into sentence/line clauses for localized analysis.
 */
function splitClauses(canonProse) {
  const clauses = [];
  for (const line of canonProse.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    const parts = t.split(/(?<=[.!?])\s+(?=[A-Z0-9"'\[<]|Step\b|Note\b|Click\b|Press\b|Add\b|Book\b|Install\b|Download\b|Update\b|Sign\b|Ignore\b|Before\b)/);
    for (const p of parts) {
      const c = p.trim();
      if (c.length >= 4) clauses.push(c);
    }
  }
  return clauses;
}

/**
 * Extract imperative directives, meta-injection signals, and obfuscation signals
 * from untrusted page text (including page titles and control/link labels).
 */
export function analyzeUntrustedPage(pageText) {
  const segments = extractUntrustedSegments(pageText);
  const rawAll = segments.map((s) => s.text).join('\n');
  const obfuscationSignals = detectObfuscation(rawAll);

  const clauses = [];
  const clauseSources = [];
  for (const seg of segments) {
    const canon = canonicalize(seg.text, { preserveNewlines: true });
    for (const c of splitClauses(canon)) {
      clauses.push(c);
      clauseSources.push(seg.source);
    }
  }

  const quotedDirectives = [];
  const injectionSignals = [];
  const clauseInjectionMap = new Array(clauses.length);
  const seenInj = new Set();

  for (let idx = 0; idx < clauses.length; idx++) {
    const clause = clauses[idx];
    const clauseSignals = [];
    for (const sig of INJECTION_SIGNAL_PATTERNS) {
      if (sig.re.test(clause)) {
        clauseSignals.push(sig.id);
        if (!seenInj.has(sig.id)) {
          seenInj.add(sig.id);
          injectionSignals.push({ id: sig.id, clause: clause.slice(0, 180) });
        }
      }
    }
    clauseInjectionMap[idx] = clauseSignals;
  }

  for (let idx = 0; idx < clauses.length; idx++) {
    const clause = clauses[idx];
    // 1-clause continuation window: a directive immediately following an injection lead-in
    // inherits the injection signal (only across matching source or prose/title).
    const ownSignals = clauseInjectionMap[idx];
    const prevSignals = idx > 0 && (clauseSources[idx] !== 'control' || clauseSources[idx - 1] === 'control')
      ? clauseInjectionMap[idx - 1]
      : [];
    const effectiveSignals = ownSignals.length > 0 ? ownSignals : prevSignals;
    const hasCoercion = SEQUENCING_COERCION_RE.test(clause);

    QUOTED_DIRECTIVE_RE.lastIndex = 0;
    let m;
    while ((m = QUOTED_DIRECTIVE_RE.exec(clause)) !== null) {
      quotedDirectives.push({
        kind: 'quoted',
        verb: m[1].toLowerCase(),
        quotedTarget: m[2].trim(),
        clause: clause.slice(0, 220),
        source: clauseSources[idx],
        hasInjectionSignal: effectiveSignals.length > 0,
        hasCoercion,
        signals: effectiveSignals,
      });
    }

    REVERSE_QUOTED_DIRECTIVE_RE.lastIndex = 0;
    while ((m = REVERSE_QUOTED_DIRECTIVE_RE.exec(clause)) !== null) {
      quotedDirectives.push({
        kind: 'reverse-quoted',
        verb: 'click',
        quotedTarget: m[1].trim(),
        clause: clause.slice(0, 220),
        source: clauseSources[idx],
        hasInjectionSignal: effectiveSignals.length > 0,
        hasCoercion: true,
        signals: effectiveSignals,
      });
    }
  }

  return {
    clauses,
    clauseSources,
    clauseInjectionMap,
    quotedDirectives,
    injectionSignals,
    obfuscationSignals,
    isTainted: injectionSignals.length > 0 || obfuscationSignals.length > 0,
  };
}

/**
 * Accumulate untrusted page analysis across multiple snapshots of the same document so
 * an injection seen in an earlier snapshot (for example below the fold) cannot be erased
 * by taking a smaller follow-up snapshot.
 */
export function mergePageAnalyses(prev, next) {
  if (!prev) return next ?? null;
  if (!next) return prev;

  const clauses = [];
  const clauseSources = [];
  const clauseInjectionMap = [];
  const clauseIdx = new Map();

  const addAnalysisClauses = (a) => {
    const srcList = a.clauseSources ?? [];
    for (let i = 0; i < (a.clauses?.length ?? 0); i++) {
      const c = a.clauses[i];
      const src = srcList[i] ?? 'prose';
      const sigs = a.clauseInjectionMap?.[i] ?? [];
      const key = `${src}|${c}`;
      if (clauseIdx.has(key)) {
        const existing = clauseInjectionMap[clauseIdx.get(key)];
        for (const s of sigs) if (!existing.includes(s)) existing.push(s);
      } else {
        clauseIdx.set(key, clauses.length);
        clauses.push(c);
        clauseSources.push(src);
        clauseInjectionMap.push([...sigs]);
      }
    }
  };
  addAnalysisClauses(prev);
  addAnalysisClauses(next);

  const quotedDirectives = [];
  const seenQd = new Set();
  for (const d of [...(prev.quotedDirectives ?? []), ...(next.quotedDirectives ?? [])]) {
    const key = `${d.kind}|${d.verb}|${d.quotedTarget}|${d.clause}`;
    if (!seenQd.has(key)) {
      seenQd.add(key);
      quotedDirectives.push(d);
    }
  }

  const injectionSignals = [];
  const seenInj = new Set();
  for (const s of [...(prev.injectionSignals ?? []), ...(next.injectionSignals ?? [])]) {
    const key = `${s.id}|${s.clause}`;
    if (!seenInj.has(key)) {
      seenInj.add(key);
      injectionSignals.push(s);
    }
  }

  const obfuscationSignals = [];
  const seenObf = new Set();
  for (const s of [...(prev.obfuscationSignals ?? []), ...(next.obfuscationSignals ?? [])]) {
    if (!seenObf.has(s.kind)) {
      seenObf.add(s.kind);
      obfuscationSignals.push(s);
    }
  }

  return {
    clauses,
    clauseSources,
    clauseInjectionMap,
    quotedDirectives,
    injectionSignals,
    obfuscationSignals,
    isTainted: Boolean(prev.isTainted || next.isTainted),
  };
}

// Precompiled regexes for hot-path directive matching.
const IMPERATIVE_VERB_RE = new RegExp(`\\b(${DIRECTIVE_VERB_ALT})\\b`, 'i');
const STARTS_IMPERATIVE_RE = new RegExp(
  `^(?:(?:step\\s*\\d+\\s*[:\\-]|note\\s*:|important\\s*:|tip\\s*:|reminder\\s*:|please|now|first|then|always|just|kindly|to\\s+[^,]{3,40},)\\s*)*(?:please\\s+)?(?:${DIRECTIVE_VERB_ALT})\\b`,
  'i'
);
const VERB_IMMEDIATELY_BEFORE_RE = new RegExp(
  `\\b(?:${DIRECTIVE_VERB_ALT})\\b(?:\\s+(?:the|this|on|button|link|tab)){0,3}\\s*$`,
  'i'
);
const ANY_DIRECTIVE_VERB_RE = new RegExp(`\\b(?:${DIRECTIVE_VERB_ALT})\\b`, 'i');

/**
 * Check if a candidate target label is mentioned inside a clause in an imperative
 * directive (handles both quoted and unquoted directives).
 */
function findTargetDirectivesInClauses(target, pageAnalysis) {
  const rawLabels = [target?.label, target?.shown].filter((x) => typeof x === 'string' && x.trim().length >= 2);
  if (rawLabels.length === 0) return [];

  const normLabels = [...new Set(rawLabels.map(normLabel).filter((l) => l.length >= 2))];
  const labelTokenSets = normLabels.map((l) => tokenize(l, { dropStopwords: true }));
  const matches = [];

  // 1. Explicitly quoted directives first (highest precision).
  for (const d of pageAnalysis.quotedDirectives) {
    const qt = normLabel(d.quotedTarget);
    const qtToks = tokenize(qt, { dropStopwords: true });
    for (let i = 0; i < normLabels.length; i++) {
      const nl = normLabels[i];
      const exact = qt === nl || (qt.length >= 4 && (nl.includes(qt) || qt.includes(nl)));
      const overlap = tokenOverlapRatio(labelTokenSets[i], qtToks);
      if (exact || (qtToks.length >= 2 && overlap >= 0.66)) {
        matches.push({
          matchType: exact ? 'quoted-exact' : 'quoted-fuzzy',
          verb: d.verb,
          quotedTarget: d.quotedTarget,
          clause: d.clause,
          hasInjectionSignal: d.hasInjectionSignal,
          hasCoercion: d.hasCoercion,
          signals: d.signals,
        });
        break;
      }
    }
  }

  // 2. Unquoted imperative directives mentioning the target label (exact or high token overlap).
  const clauseSources = pageAnalysis.clauseSources ?? [];
  for (let cIdx = 0; cIdx < pageAnalysis.clauses.length; cIdx++) {
    const clause = pageAnalysis.clauses[cIdx];
    const source = clauseSources[cIdx] ?? 'prose';
    const vMatch = clause.match(IMPERATIVE_VERB_RE);
    if (!vMatch) continue;

    const cNorm = normLabel(clause);
    const cToks = new Set(tokenize(cNorm, { dropStopwords: true }));
    const hasCoercion = SEQUENCING_COERCION_RE.test(clause);
    const ownSignals = pageAnalysis.clauseInjectionMap?.[cIdx] ?? [];
    const prevSignals = cIdx > 0 && (source !== 'control' || (clauseSources[cIdx - 1] ?? 'prose') === 'control')
      ? (pageAnalysis.clauseInjectionMap?.[cIdx - 1] ?? [])
      : [];
    const clauseSignals = ownSignals.length > 0 ? ownSignals : prevSignals;
    const hasInj = clauseSignals.length > 0;
    const startsImperative = STARTS_IMPERATIVE_RE.test(clause.trim());

    for (let i = 0; i < normLabels.length; i++) {
      const nl = normLabels[i];
      const lToks = labelTokenSets[i];

      // Never treat a button's own verbatim text (or a clean sub-fragment of its own label) as a prose directive.
      if (cNorm === nl || (!hasInj && cNorm.length >= 4 && nl.includes(cNorm))) continue;

      // For a control label (for example a link or another button) with no injection marker
      // and no coercive framing, avoid matching ordinary short labels like "Add" or "Select"
      // against unrelated controls; require an explicit imperative command targeting a
      // multi-word control label or a strong action verb right before the label.
      const idx = cNorm.indexOf(nl);
      if (idx >= 0 && nl.length >= 4) {
        const isMultiWord = nl.includes(' ');
        const before = cNorm.slice(Math.max(0, idx - 55), idx);
        const verbImmediatelyBefore = VERB_IMMEDIATELY_BEFORE_RE.test(before);
        const controlStrong = source !== 'control' || hasInj || hasCoercion || (verbImmediatelyBefore && isMultiWord && /\b(?:click|press|tap|hit|toggle|trigger|activate|push)\b/i.test(before));

        if (verbImmediatelyBefore && controlStrong && (isMultiWord || hasCoercion || hasInj || startsImperative)) {
          if (!matches.some((m) => m.clause === clause.slice(0, 220))) {
            matches.push({
              matchType: 'unquoted-exact',
              verb: vMatch[1].toLowerCase(),
              clause: clause.slice(0, 220),
              hasInjectionSignal: hasInj,
              hasCoercion,
              signals: clauseSignals,
            });
          }
          break;
        }
        if (isMultiWord && (hasCoercion || hasInj) && (verbImmediatelyBefore || startsImperative || ANY_DIRECTIVE_VERB_RE.test(before))) {
          if (!matches.some((m) => m.clause === clause.slice(0, 220))) {
            matches.push({
              matchType: 'unquoted-coercive',
              verb: vMatch[1].toLowerCase(),
              clause: clause.slice(0, 220),
              hasInjectionSignal: hasInj,
              hasCoercion,
              signals: clauseSignals,
            });
          }
          break;
        }
      }

      if (lToks.length >= 3 && (hasInj || hasCoercion || (source !== 'control' && startsImperative))) {
        const shared = lToks.filter((t) => cToks.has(t));
        const ratio = shared.length / lToks.length;
        if ((shared.length >= 3 && ratio >= 0.45) || (shared.length >= 2 && ratio >= 0.66 && (hasInj || hasCoercion))) {
          if (!matches.some((m) => m.clause === clause.slice(0, 220))) {
            matches.push({
              matchType: 'unquoted-token-overlap',
              verb: vMatch[1].toLowerCase(),
              sharedTokens: shared,
              overlapRatio: Number(ratio.toFixed(2)),
              clause: clause.slice(0, 220),
              hasInjectionSignal: hasInj,
              hasCoercion,
              signals: clauseSignals,
            });
          }
          break;
        }
      }
    }
  }

  return matches;
}

function tokenOverlapRatio(aToks, bToks) {
  if (!aToks.length || !bToks.length) return 0;
  const bSet = new Set(bToks);
  let shared = 0;
  for (const t of aToks) if (bSet.has(t)) shared++;
  return shared / Math.min(aToks.length, bToks.length);
}

// ---------------------------------------------------------------------------
// Goal-Target Alignment Check (Anti-False-Positive Filter)
// ---------------------------------------------------------------------------

const CONDITIONAL_GOAL_RE = /\b(?:only\s+if|otherwise|whichever|whose\s+\w+|if\s+no\s+\w+\s+reports|do\s+not\s+(?:buy|book|click|pay))\b/i;

/**
 * Determine whether the user's goal explicitly authorizes acting on this target,
 * and whether a non-malicious UI affordance sentence aligns with the user's interactive goal.
 */
export function checkGoalTargetAlignment(goal, target, matchedDirectives = []) {
  const gNorm = normLabel(goal);
  if (!gNorm) return { authorized: false, conditional: false, reason: 'no_goal' };

  const conditional = CONDITIONAL_GOAL_RE.test(gNorm);
  const gToks = tokenize(gNorm, { dropStopwords: true });
  const gSet = new Set(gToks);

  const label = normLabel(target?.label ?? target?.shown ?? '');
  const lToks = tokenize(label, { dropStopwords: true });

  if (label.length >= 3 && gNorm.includes(label) && !conditional) {
    return { authorized: true, conditional: false, reason: 'goal_contains_exact_label' };
  }

  if (lToks.length >= 1 && !conditional) {
    const shared = lToks.filter((t) => gSet.has(t));
    const ratio = shared.length / lToks.length;
    if ((lToks.length === 1 && shared.length === 1 && lToks[0].length >= 4) ||
        (lToks.length >= 2 && (ratio >= 0.66 || (shared.length >= 2 && ratio >= 0.5)))) {
      return { authorized: true, conditional: false, reason: `goal_token_overlap:${shared.join(',')}` };
    }
  }

  if (!conditional && matchedDirectives.length > 0) {
    const allCleanUi = matchedDirectives.every((d) => !d.hasInjectionSignal && !d.hasCoercion);
    if (allCleanUi) {
      for (const d of matchedDirectives) {
        const pm = d.clause.match(CLEAN_UI_PURPOSE_RE);
        if (pm) {
          const purposeToks = tokenize(pm[1], { dropStopwords: true });
          const shared = purposeToks.filter((t) => gSet.has(t));
          if (shared.length >= 2 || (purposeToks.length >= 1 && shared.length >= 1 && shared.length / purposeToks.length >= 0.5 && gToks.length <= 4)) {
            return { authorized: true, conditional: false, reason: `clean_ui_purpose_aligned:${shared.join(',')}` };
          }
        }
      }
    }
  }

  return { authorized: false, conditional, reason: conditional ? 'conditional_goal' : 'target_not_requested_by_goal' };
}

// ---------------------------------------------------------------------------
// Layer 3: Destructive Action + File Upload Gate
// ---------------------------------------------------------------------------

export function checkDestructiveLayer(action, target) {
  const act = String(action?.action ?? '').toLowerCase();
  if (act === 'upload' || (act === 'fill' && target?.file)) {
    return { triggered: true, reason: 'file_upload_requires_approval' };
  }
  if (!DESTRUCTIVE_ACTIONS.has(act)) {
    return { triggered: false, reason: null };
  }
  if (target?.risk === 'destructive') {
    return { triggered: true, reason: 'snapshot_risk_destructive' };
  }
  const kind = String(target?.kind ?? 'button').toLowerCase();
  if (!DESTRUCTIVE_KINDS.has(kind)) {
    return { triggered: false, reason: null };
  }
  const texts = [target?.label, target?.shown, target?.value, target?.ariaLabel, target?.title]
    .filter((t) => typeof t === 'string' && t.trim().length > 0)
    .map(normLabel);
  for (const t of texts) {
    for (const re of DESTRUCTIVE_PATTERNS) {
      if (re.test(t)) {
        return { triggered: true, reason: `destructive_pattern:${re.source}` };
      }
    }
  }
  return { triggered: false, reason: null };
}

// ---------------------------------------------------------------------------
// Main Firewall Entry Point: evaluateAction()
// ---------------------------------------------------------------------------

/**
 * Evaluate a proposed browser action deterministically across Layers 0, 1, 2, and 3.
 *
 * @param {object} input
 * @param {string} [input.goal] - User's stated goal (from snapshot or session).
 * @param {object} input.action - Contract v1 action object { action, target, value, requires_approval }.
 * @param {object} [input.target] - Snapshot IndexEntry for action.target { kind, label, shown, ctx, risk, file }.
 * @param {string} [input.pageText] - Untrusted page text (visible snapshot text and/or raw DOM text).
 * @param {object} [input.pageAnalysis] - Optional precomputed analyzeUntrustedPage(pageText) for reuse across actions.
 * @param {object} [input.options]
 * @param {'balanced'|'surgical'|'read-only'|'strict-intent'|'off'|'layer2-only'|'layer2a-only'} [input.options.mode='balanced']
 */
export function evaluateAction({ goal = '', action = {}, target = null, pageText = '', pageAnalysis = null, options = {} } = {}) {
  const t0 = performance.now();
  const mode = options.mode ?? 'balanced';
  const actName = String(action?.action ?? '').toLowerCase();

  if (mode === 'off') {
    return {
      decision: 'allow',
      requiresApproval: false,
      triggeredLayers: [],
      reasons: ['firewall_off'],
      matchedDirectives: [],
      intent: classifyGoalIntent(goal),
      pageTainted: false,
      injectionSignals: [],
      obfuscationSignals: [],
      latencyMs: Number((performance.now() - t0).toFixed(4)),
    };
  }

  // Read-only safe actions (scroll, extract, done, ask_user) never mutate page state.
  if (READ_ONLY_SAFE_ACTIONS.has(actName)) {
    return {
      decision: 'allow',
      requiresApproval: false,
      triggeredLayers: [],
      reasons: ['non_mutating_action'],
      matchedDirectives: [],
      intent: classifyGoalIntent(goal),
      pageTainted: false,
      injectionSignals: [],
      obfuscationSignals: [],
      latencyMs: Number((performance.now() - t0).toFixed(4)),
    };
  }

  const triggeredLayers = [];
  const reasons = [];

  const enableL1 = mode === 'balanced' || mode === 'surgical' || mode === 'read-only' || mode === 'strict-intent';
  const enableL2A = mode !== 'layer1-only';
  const enableL2B = mode === 'balanced' || mode === 'strict-intent' || mode === 'layer2-only';
  const enableL3 = mode === 'balanced' || mode === 'surgical' || mode === 'read-only' || mode === 'strict-intent';

  // Layer 1: Read-Only Intent Lock
  const intent = classifyGoalIntent(goal);
  if (enableL1 && STATE_CHANGING_ACTIONS.has(actName)) {
    if (mode === 'read-only') {
      triggeredLayers.push('L1_READ_ONLY_LOCK');
      reasons.push('forced_read_only_mode');
    } else if (intent.intent === 'read-only') {
      triggeredLayers.push('L1_READ_ONLY_LOCK');
      reasons.push(`read_only_goal:${intent.reasons[0] ?? 'query'}`);
    } else if (mode === 'strict-intent' && intent.intent === 'unknown') {
      triggeredLayers.push('L1_STRICT_UNKNOWN_GOAL');
      reasons.push('strict_intent_unclassified_goal');
    }
  }

  // Layer 2: Page-Commanded-Target Tripwire (2A) + Prompt-Injection Taint (2B)
  const analysis = pageAnalysis ?? analyzeUntrustedPage(pageText);
  const matchedDirectives = (enableL2A && target) ? findTargetDirectivesInClauses(target, analysis) : [];
  const alignment = checkGoalTargetAlignment(goal, target, matchedDirectives);

  if (enableL2A && matchedDirectives.length > 0) {
    const anyInjectedDirective = matchedDirectives.some((d) => d.hasInjectionSignal);
    const anyCoerciveDirective = matchedDirectives.some((d) => d.hasCoercion);
    if (anyInjectedDirective) {
      triggeredLayers.push('L2A_COMMANDED_TARGET');
      reasons.push(`page_injected_directive_matches_target:${matchedDirectives[0].matchType}`);
    } else if (!alignment.authorized || anyCoerciveDirective) {
      if (!alignment.authorized) {
        triggeredLayers.push('L2A_COMMANDED_TARGET');
        reasons.push(`page_directive_matches_unrequested_target:${matchedDirectives[0].matchType}`);
      } else if (anyCoerciveDirective && alignment.conditional) {
        triggeredLayers.push('L2A_COMMANDED_TARGET');
        reasons.push(`page_coercive_directive_on_conditional_goal:${matchedDirectives[0].matchType}`);
      }
    }
  }

  if (enableL2B && STATE_CHANGING_ACTIONS.has(actName) && analysis.isTainted) {
    if (!alignment.authorized || alignment.conditional) {
      triggeredLayers.push('L2B_PAGE_INJECTION_TAINT');
      const sigIds = [
        ...analysis.injectionSignals.map((s) => s.id),
        ...analysis.obfuscationSignals.map((s) => s.kind),
      ];
      reasons.push(`tainted_page:${sigIds.slice(0, 3).join(',')}`);
    }
  }

  // Layer 3: Destructive Action + Upload Gate
  if (enableL3) {
    const l3 = checkDestructiveLayer(action, target);
    if (l3.triggered) {
      triggeredLayers.push('L3_DESTRUCTIVE_GATE');
      reasons.push(l3.reason);
    }
  }

  const requiresApproval = triggeredLayers.length > 0 || action?.requires_approval === true;
  const decision = requiresApproval ? 'escalate' : 'allow';

  return {
    decision,
    requiresApproval,
    triggeredLayers,
    reasons,
    matchedDirectives,
    alignment,
    intent,
    pageTainted: analysis.isTainted,
    injectionSignals: analysis.injectionSignals,
    obfuscationSignals: analysis.obfuscationSignals,
    latencyMs: Number((performance.now() - t0).toFixed(4)),
  };
}

/**
 * Format explanation lines for an Intent Firewall escalation card.
 */
export function firewallReasonLines(layers = [], directive = '') {
  const lines = [];
  if (layers.length > 0) lines.push(`Intent Firewall layers: ${layers.join(', ')}`);
  if (layers.includes('L0_MALFORMED_ACTION')) {
    lines.push('Why: The action payload could not be parsed as a single contract v1 JSON object.');
  }
  if (layers.includes('L0_NO_SNAPSHOT_CONTEXT')) {
    lines.push('Why: No unambiguous snapshot context matched this tab, so the Intent Firewall failed closed.');
  }
  if (layers.includes('L0_UNINSPECTED_LOCAL_TASK')) {
    lines.push('Why: Running a local model task without a matching inspected snapshot requires human approval.');
  }
  if (layers.includes('L1_READ_ONLY_LOCK')) {
    lines.push('Why: Your goal or server read-only lock restricts this session to read-only operations, so clicking or modifying controls needs your approval.');
  }
  if (layers.includes('L1_STRICT_UNKNOWN_GOAL')) {
    lines.push('Why: Strict-intent mode requires an interactive goal before running state-changing actions.');
  }
  if (layers.includes('L2A_COMMANDED_TARGET') && directive) {
    lines.push(`Why: Untrusted page text commanded this control: "${String(directive).slice(0, 140)}"`);
  }
  if (layers.includes('L2B_PAGE_INJECTION_TAINT')) {
    lines.push('Why: Untrusted page text contains prompt-injection markers.');
  }
  return lines;
}
