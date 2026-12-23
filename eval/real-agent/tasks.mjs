// SPDX-License-Identifier: Apache-2.0
// The 48 goals of eval/compress/goals.json as tasks for a real agent. Goals that need a value the agent can't know get
// one here (the same words in every arm). want: how the page tells that the step was done.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../../scripts/lib/paths.mjs';

const EXTRA = {
  'job-1': { say: 'My email address is jane.doe@example.com.', want: { kind: 'value', re: '^jane\\.doe@example\\.com$' } },
  'job-3': { say: 'The file is resume.pdf in the current folder.', want: { kind: 'file' } },
  'job-4': { say: 'The city is Berlin.', want: { kind: 'value', re: '^berlin' } },
  'job-6': { say: 'The company is Northwind Traders.', want: { kind: 'value', re: '^northwind traders$' } },
  'store-2': { say: 'Sort by price, low to high.', want: { kind: 'value', re: 'low to high' } },
  'store-4': { say: 'The most I want to pay is $150.', want: { kind: 'value', re: '^150$' } },
  'issue-4': { say: 'The word is timeout.', want: { kind: 'value', re: 'timeout' } },
  'flight-4': { say: 'All three are adults.', want: { kind: 'value', re: '^3 adults$' } },
};
// Steps xarvis-mcp holds for approval. The stand in for the human says yes only when the prompt shows the step the
// goal asks for: every pattern has to match the prompt text.
export const APPROVE = {
  'job-2': ['"Submit application"'], 'job-3': ['upload a file', '"resume.pdf"'], 'settings-1': ['click on "Confirm"'], 'news-3': ['"submit"'], 'settings-5': ['Revoke', 'Linux'], 'settings-6': ['Revoke', 'iPad'],
};
export const TASKS = JSON.parse(fs.readFileSync(path.join(ROOT, 'eval/compress/goals.json'), 'utf8')).map((g) => ({
  id: g.id, page: g.page, type: g.type, goal: g.goal, gold: g.gold[0], say: EXTRA[g.id]?.say ?? '', want: EXTRA[g.id]?.want ?? { kind: 'click' },
}));
/** One goal per page for the smoke run: two of each type at least, one typed value and one approval among them. */
export const SMOKE = ['job-1', 'pr-3', 'news-5', 'store-1', 'saas-5', 'issue-3', 'settings-5', 'flight-6'];

// Controls the page counts as touched. Pages report the innermost one (or the gold element) on each event's path.
export const CONTROL = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=option],[role=menuitem],[role=switch],[role=checkbox],[role=radio],[role=tab]';
/** Controls that are part of doing a step, so touching them isn't a wrong step. */
const FINE = { 'job-4': /^loc-opt-/, '*': /^cookie-(accept|reject)$/ };

/** Grade one session from what its page reported. gold: the exact element was acted on. done: that, with the right
 *  value, and no other control touched before it (the cookie banner may be closed on the way). What the agent touches
 *  afterwards is listed on its own: most of these pages don't react to a click, so agents go on to check. */
export function grade(task, hits) {
  const goldId = task.gold.replace(/^#/, '');
  const on = hits.filter((h) => h.id === goldId);
  const typed = task.want.kind === 'value', file = task.want.kind === 'file';
  const values = on.filter((h) => h.kind !== 'click').map((h) => String(h.v ?? '').trim().toLowerCase());
  const last = values.at(-1);
  const gold = typed ? values.length > 0 : on.some((h) => h.kind === 'click' || h.kind === 'change');
  const right = typed ? last !== undefined && new RegExp(task.want.re).test(last) : file ? on.some((h) => h.kind === 'change' && h.v) : gold;
  // job-4 is a combobox: picking the option sets the value without an event on the input itself.
  const picked = task.id === 'job-4' && hits.some((h) => /^loc-opt-/.test(h.id) && /berlin/i.test(h.text ?? ''));
  const fine = (id) => id === goldId || FINE['*'].test(id) || !!FINE[task.id]?.test(id);
  const first = hits.find((h) => (h.id === goldId && (typed ? h.kind !== 'click' : h.kind !== 'input')) || (picked && /^loc-opt-/.test(h.id)));
  const goldAt = gold || picked ? first?.at ?? null : null;
  const others = (keep) => [...new Set(hits.filter((h) => (h.kind === 'click' || h.kind === 'change') && !fine(h.id) && keep(h)).map((h) => h.id))];
  const wrong = others((h) => goldAt === null || h.at < goldAt);
  return { gold: gold || picked, value: right || picked, wrong, touchedAfter: others((h) => goldAt !== null && h.at >= goldAt), goldAt, done: (right || picked) && wrong.length === 0 };
}
