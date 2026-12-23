// SPDX-License-Identifier: Apache-2.0
// The deterministic verifier: model text in, a checked action (or the first reasons it is wrong) out.
// Every action the model proposes goes through here before anything touches the page.
import { ACTION_RULES, ACTIONS, ID_RE, KEY_ORDER, THOUGHT_MAX_WORDS, type Action, type ActionName, type SnapshotIndex } from './contract.ts';
import { needsApproval, normText } from './risk.ts';
import { clip } from './snapshot.ts';
import { CONTRACT } from './contract.ts';

export interface VerifyResult {
  ok: boolean;
  action: Action | null;
  errors: string[];
  /** The model said requires_approval false on a destructive target and code raised it. */
  approval_forced: boolean;
}

/** The first top level JSON object in text (after an optional ``` fence), or null. String aware. */
export function firstJsonObject(text: string): string | null {
  const s = text.replace(/^\s*```(?:json)?\s*/i, '');
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return s.slice(start, i + 1);
  }
  return null;
}

const words = (s: string): number => s.trim().split(/\s+/).filter(Boolean).length;

export function verifyAction(text: string, index: SnapshotIndex): VerifyResult {
  const fail = (...errors: string[]): VerifyResult => ({ ok: false, action: null, errors, approval_forced: false });
  const body = firstJsonObject(text);
  if (body === null) return fail('no JSON object found');
  let o: unknown;
  try { o = JSON.parse(body); } catch (e) { return fail(`JSON syntax error: ${(e as Error).message}`); }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return fail('top level value is not an object');
  const obj = o as Record<string, unknown>;
  const errors: string[] = [];
  // click and targeted scroll ignore their value, so null or a missing one is "" (1.0.4). Agents often send null there.
  if ((obj.action === 'click' || (obj.action === 'scroll' && typeof obj.target === 'string')) && (obj.value === null || obj.value === undefined)) obj.value = '';
  // check with a JSON true or false says the same as the text (1.1.0).
  if (obj.action === 'check' && typeof obj.value === 'boolean') obj.value = String(obj.value);
  for (const k of Object.keys(obj)) if (!(KEY_ORDER as string[]).includes(k)) errors.push(`unknown key "${k}"`);
  for (const k of KEY_ORDER) if (!(k in obj)) errors.push(`missing key "${k}"`);
  if (errors.length) return fail(...errors);
  const { thought, action, target, value, requires_approval } = obj;
  if (typeof thought !== 'string') errors.push('thought must be a string');
  if (typeof action !== 'string' || !(ACTIONS as string[]).includes(action)) errors.push(`unknown action ${JSON.stringify(action)}`);
  if (target !== null && typeof target !== 'string') errors.push('target must be a string id or null');
  if (typeof value !== 'string') errors.push('value must be a string');
  if (typeof requires_approval !== 'boolean') errors.push('requires_approval must be true or false');
  if (errors.length) return fail(...errors);
  const a: Action = { thought: thought as string, action: action as ActionName, target: target as string | null, value: value as string, requires_approval: requires_approval as boolean };

  if (words(a.thought) > THOUGHT_MAX_WORDS) errors.push(`thought has ${words(a.thought)} words, the limit is ${THOUGHT_MAX_WORDS}`);
  if (a.thought.length > 160) errors.push(`thought has ${a.thought.length} characters, the limit is 160`);
  if (a.value.length > 500) errors.push('value is longer than 500 characters');
  const rule = ACTION_RULES[a.action];
  if (rule.target === 'required' && a.target === null) errors.push(`${a.action} needs a target`);
  if (rule.target === 'null' && a.target !== null) errors.push(`${a.action} takes target null`);
  const entry = a.target !== null ? index[a.target] : undefined;
  if (a.target !== null) {
    if (!ID_RE.test(a.target)) errors.push(`target ${a.target} is not an element id`);
    else if (!entry) errors.push(`target ${a.target} is not on the current page`);
    else if (Array.isArray(rule.kinds) && !rule.kinds.includes(entry.kind)) errors.push(`${a.action} cannot target a ${entry.kind} (${a.target})`);
    else if (entry.disabled && a.action !== 'scroll' && a.action !== 'extract') errors.push(`target ${a.target} is disabled`);
  }
  if (errors.length) return fail(...errors);

  if (a.action === 'select' && entry?.opts && entry.opts.length) {
    const want = normText(a.value);
    // The snapshot shows long options clipped; a value copied from there names the full option, and is rewritten to it.
    const max = CONTRACT.snapshot.attributes.opts.max_item_chars as number;
    const opts = entry.opts;
    const full = opts.find((o) => normText(o) === want) ?? opts.find((o) => normText(clip(o, max)) === want)
      ?? opts[entry.optText?.findIndex((t) => normText(t) === want) ?? -1];
    if (full === undefined) errors.push(`"${a.value}" is not an option of ${a.target}`);
    else a.value = full;
  }
  if (a.action === 'check' && a.value !== 'true' && a.value !== 'false') errors.push('check value must be "true" or "false"');
  if (a.action === 'scroll' && a.target === null && a.value !== 'down' && a.value !== 'up') errors.push('scroll value must be "down" or "up"');
  // click and targeted scroll take value ""; anything else there is ignored and normalized away (1.0.2).
  if (a.action === 'click' || (a.action === 'scroll' && a.target !== null)) a.value = '';
  if (a.action === 'fill' && entry && (entry.kind === 'input' || entry.kind === 'combobox') && /[\r\n]/.test(a.value)) errors.push('fill value for an input may not contain a newline');
  const upload = a.action === 'fill' && !!entry?.file;
  if (upload && !a.value.trim()) errors.push('fill on a file input needs the path of a file');
  if (errors.length) return fail(...errors);

  let forced = false;
  // Handing a page a local file is sending it: always the human's call.
  if ((upload || needsApproval(a.action, entry?.risk)) && !a.requires_approval) { a.requires_approval = true; forced = true; }
  return { ok: true, action: a, errors: [], approval_forced: forced };
}
