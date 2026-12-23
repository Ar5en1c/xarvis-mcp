// SPDX-License-Identifier: Apache-2.0
// The locked xarvis.dom_action.v1 contract, read from schema/dom_action_contract_v1.json so the runtime,
// the tests and the youxai-dom-2b training data all use one file.
import raw from '../../../schema/dom_action_contract_v1.json' with { type: 'json' };

export const CONTRACT = raw;
export const CONTRACT_ID: string = raw.contract;

export type Kind = 'input' | 'textarea' | 'select' | 'combobox' | 'checkbox' | 'radio' | 'button' | 'link' | 'table';
export type ActionName = 'click' | 'fill' | 'select' | 'check' | 'scroll' | 'extract' | 'ask_user' | 'done';
export type ElState = 'checked' | 'unchecked' | 'expanded' | 'collapsed';

export const KINDS = raw.snapshot.kinds as Kind[];
export const ACTIONS = raw.action.json_schema.properties.action.enum as ActionName[];
export const KEY_ORDER = raw.action.key_order as (keyof Action)[];
export const ID_RE = new RegExp(raw.snapshot.id_pattern);
export const THOUGHT_MAX_WORDS: number = raw.action.thought_max_words;
export const SNAPSHOT_MAX_CHARS: number = raw.snapshot.max_chars;
export const SNAPSHOT_MAX_TOKENS: number = raw.snapshot.max_tokens;

/** One action as the model emits it. */
export interface Action {
  thought: string;
  action: ActionName;
  target: string | null;
  value: string;
  requires_approval: boolean;
}

/** What the verifier needs to know about each id of a snapshot. */
/** ctx: text of the element's row or container (not rendered), so an approval names which one of several alike. */
export interface IndexEntry { kind: Kind; label: string; opts?: string[]; risk?: 'destructive'; disabled?: boolean; ctx?: string; shown?: string; optText?: string[]; /** input[type=file]: fill uploads a file. */ file?: boolean }
export type SnapshotIndex = Record<string, IndexEntry>;

type ActionRule = { target: 'required' | 'optional' | 'null'; kinds?: Kind[] | 'any' };
export const ACTION_RULES = raw.action.actions as unknown as Record<ActionName, ActionRule>;

/** The canonical one line form the model is trained to emit. */
export function canonicalAction(a: Action): string {
  const o: Record<string, unknown> = {};
  for (const k of KEY_ORDER) o[k] = a[k];
  return JSON.stringify(o);
}
