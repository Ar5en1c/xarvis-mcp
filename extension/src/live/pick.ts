// SPDX-License-Identifier: Apache-2.0
// The d1 decision model as the picker of a spoken command's first control: which commands it gets, the question it is
// asked (the wording of the 48 command comparison, eval/live/bakeoff-d1.py), and the action its answer stands for. Pure
// functions: the model and the page are the caller's.
import type { Action, IndexEntry, SnapshotIndex } from '../contract/contract.ts';
import { tidy } from './intent.ts';
import { asksToWrite, oneThing, spokenWords } from './spoken.ts';

export interface PickQuestion { state: Record<string, string>; instructions: string; options: { key: string; description: string | null }[] }
export interface PickAnswer { choice: string; p: number }
export interface PagePart { text: string; index: SnapshotIndex; more?: string }

/** Below this d1 is more likely wrong than right, so the planning model takes the step. */
export const PICK_MIN = 0.5;
/** From here on its choice counts as something the person said. Set before any run in the agent (eval/LIVE_VOICE.md). */
export const PICK_SURE = 0.9;

/**
 * A negation or a condition anywhere, a question, or talk that is not a command: nothing on the page is being picked.
 * A question word further in is no question ("check what alerts I have").
 */
const NOT_A_PICK = /\b(?:don't|do not|dont|never|not|without|unless|if|except|before|instead|until|when|maybe)\b|^(?:how|what|which|why|who|where|is|are|do|does|did|should|yes|yeah|yep|no|nope|ok|okay|thanks|thank you|hello|hi|hey|good|great|nice|cool|sorry|wait|read|tell|extract|count|compare|list|explain|translate|remember)\b/i;
/** The control picked is only where these begin: the loop goes on after it. */
const GOES_ON = /^(?:search|find|look|book|reserve|order|buy|log|sign|register|check out|apply for|fill)\b/i;

/** "Open it", "remove that filter". Not "tickets that are resolved": that one belongs to its own sentence. */
const POINTS_BACK = /\b(?:it|them|those|this one|that one|the first one|there)\b|^(?:\S+ )?that\b|\bthat$/i;

/** Whether a spoken command is one control to pick, as far as its words tell. */
export function isPick(clause: string): boolean {
  const c = tidy(clause);
  return c.includes(' ') && !NOT_A_PICK.test(c) && !POINTS_BACK.test(c) && !asksToWrite(c) && oneThing(spokenWords(c).trim());
}

const lineOf = (id: string, page: PagePart): string => { for (const t of [page.more, page.text]) for (const l of (t ?? '').split('\n')) if (l.startsWith(`[${id}] `)) return l; return ''; };
const attr = (line: string, k: string): string => new RegExp(` ${k}="((?:[^"\\\\]|\\\\.)*)"`).exec(line)?.[1] ?? '';
const WORD: Partial<Record<IndexEntry['kind'], string>> = { input: 'text field', textarea: 'text field', combobox: 'text field with suggestions', select: 'menu', radio: 'radio button' };

export function pickQuestion(command: string, page: PagePart): PickQuestion | null {
  const ids = Object.keys(page.index).filter((i) => page.index[i].kind !== 'table');
  if (ids.length < 2) return null;
  const options = ids.map((key) => {
    const e = page.index[key], group = attr(lineOf(key, page), 'group');
    return { key, description: `${WORD[e.kind] ?? e.kind} "${e.label}"${group ? `, next to: ${group}` : ''}${e.opts?.length ? `, options: ${e.opts.slice(0, 6).join(', ')}` : ''}` };
  });
  return { state: { page: /^title: (.*)$/m.exec(page.text)?.[1] ?? '', 'the person said': command }, instructions: 'Which control on the page does the person want to use first?', options };
}

/** For a menu that was picked: which of its options. Null when there is nothing to choose between. */
export function optionQuestion(command: string, e: IndexEntry): PickQuestion | null {
  const opts = (e.opts ?? []).filter((o) => o.trim() && !/^(?:select|choose|pick)\b.*(?:\.\.\.|…)$|^-+$/i.test(o.trim()));
  if (opts.length < 2 || opts.length > 60 || new Set(opts).size !== opts.length) return null;
  return { state: { menu: e.label, 'the person said': command }, instructions: 'Which option of this menu does the person want?', options: opts.map((o) => ({ key: o, description: o })) };
}

/**
 * What to do with the picked control. value is null when it still has to be worked out: an option of a menu, or the
 * text to type. Null as a whole when this control can't take the step, and then the planning model does it.
 */
export function pickedAction(command: string, id: string, page: PagePart): { action: Action['action']; value: string | null; ends: boolean } | null {
  const e = page.index[id], line = lineOf(id, page), c = tidy(command);
  if (!e || e.disabled) return null;
  // A control that opens something (a menu, a list) is the first step of what was asked, not all of it.
  const ends = !GOES_ON.test(c) && !/ state=collapsed\b/.test(line);
  if (e.kind === 'button' || e.kind === 'link') return { action: 'click', value: '', ends };
  if (e.kind === 'radio') return { action: 'check', value: 'true', ends };
  if (e.kind === 'checkbox') {
    const off = /\b(?:uncheck|untick|turn off|switch off|disable|deselect|unselect|clear|stop|remove|no longer|no more|opt out)\b/i.test(c), on = /\b(?:check|tick|turn on|switch on|enable|select)\b/i.test(c);
    return { action: 'check', value: String(off ? false : on ? true : !/ state=checked\b/.test(line)), ends };
  }
  if (e.kind === 'select') return { action: 'select', value: null, ends: false };
  if (e.kind === 'input' || e.kind === 'textarea' || e.kind === 'combobox') return /^\[e\d+\] input\[type=(?:file|color|range|password)\]/.test(line) ? null : { action: 'fill', value: null, ends: false };
  return null;
}

/** The start of the planning model's reply when only the text to type is left for it to write. */
export const valueStart = (id: string): string => `{"thought":"Enter the value the user gave.","action":"fill","target":"${id}","value":"`;
/** The text up to the closing quote of a JSON string, or null while it is still open. */
export function closedString(s: string): string | null {
  const m = /^((?:[^"\\]|\\.)*)"/s.exec(s);
  if (!m) return null;
  try { return JSON.parse(`"${m[1]}"`) as string; } catch { return null; }
}
