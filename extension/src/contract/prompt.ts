// SPDX-License-Identifier: Apache-2.0
// The exact prompt the model sees (and the distillation data is rendered with): system + one user message.
import { CONTRACT, type Action } from './contract.ts';
import { clip } from './snapshot.ts';

const P = CONTRACT.prompt;
/** Fill {key} slots. A function replacer, so $ sequences in page text are never read as patterns. */
const fill = (tpl: string, vals: Record<string, string>): string => tpl.replace(/\{(\w+)\}/g, (m, k: string) => (k in vals ? vals[k] : m));

/** action is '?' for a step whose model reply failed verification. */
export interface HistoryStep { action: Action['action'] | '?'; target: string | null; value: string; outcome: string }
export interface ChatMsg { role: 'system' | 'user' | 'assistant'; content: string }

export function historyText(steps: HistoryStep[]): string {
  if (!steps.length) return P.history_empty;
  const first = Math.max(0, steps.length - P.history_max_lines);
  return steps.slice(first).map((s, i) => fill(P.history_line, {
    n: String(first + i + 1), action: s.action, target: s.target ?? '-', value: clip(s.value, 40).replace(/\\/g, '\\\\').replace(/"/g, '\\"'), outcome: s.outcome,
  })).join('\n');
}

export function buildMessages(task: string, step: number, maxSteps: number, history: HistoryStep[], snapshot: string): ChatMsg[] {
  const user = fill(P.user_template, {
    task: clip(task, 400), step: String(step), max_steps: String(maxSteps), history: historyText(history), snapshot,
  });
  return [{ role: 'system', content: P.system }, { role: 'user', content: user }];
}

/** The one extra turn of the repair loop. */
export function repairMessages(base: ChatMsg[], badReply: string, error: string): ChatMsg[] {
  return [...base, { role: 'assistant', content: clip(badReply, 400) }, { role: 'user', content: `INVALID: ${error}. Reply with one corrected JSON object.` }];
}
