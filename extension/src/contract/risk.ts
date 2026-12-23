// SPDX-License-Identifier: Apache-2.0
// The hard safety classifier. Pure code, no model, no prompt: a destructive element always needs a human.
import { CONTRACT, type Kind } from './contract.ts';

const PATTERNS: RegExp[] = CONTRACT.safety.destructive_patterns.map((p) => new RegExp(p, CONTRACT.safety.pattern_flags));
const KINDS = new Set<string>(CONTRACT.safety.applies_to_kinds);
/** Why a fill on a file input does nothing outside CDP mode: an extension page cannot open a local file by path. */
export const NO_UPLOAD = 'uploading a file only works in CDP mode (xarvis-mcp --mode cdp); here the user has to choose the file themselves';
export const APPROVAL_ACTIONS = new Set<string>(CONTRACT.safety.approval_actions);

/** Lower case, whitespace collapsed, invisible format characters (Unicode Cf: soft hyphen, zero width, bidi marks, BOM) removed. */
export const normText = (s: string | null | undefined): string => String(s ?? '').replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** True when any of the element's texts matches a destructive pattern. */
export function isDestructiveText(texts: (string | null | undefined)[]): boolean {
  for (const t of texts) {
    const n = normText(t);
    if (n && PATTERNS.some((re) => re.test(n))) return true;
  }
  return false;
}

/** Risk of one element from its kind and texts (label, value attribute, aria-label, title, visible text). */
export function classifyRisk(kind: Kind, texts: (string | null | undefined)[]): 'destructive' | undefined {
  return KINDS.has(kind) && isDestructiveText(texts) ? 'destructive' : undefined;
}

/** Whether running `action` on an element of this risk must wait for a human. */
export function needsApproval(action: string, risk: 'destructive' | undefined): boolean {
  return risk === 'destructive' && APPROVAL_ACTIONS.has(action);
}
