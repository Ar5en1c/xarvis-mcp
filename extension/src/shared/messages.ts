// SPDX-License-Identifier: Apache-2.0
// Message shapes between the extension's contexts.
import type { Action, SnapshotIndex } from '../contract/contract.ts';
import type { ChatMsg } from '../contract/prompt.ts';
import type { LiveEvent } from '../live/session.ts';
import type { PickQuestion } from '../live/pick.ts';

export type ContentRequest =
  | { to: 'content'; type: 'snapshot'; goal?: string; maxTokens?: number; more?: string }
  | { to: 'content'; type: 'scroll'; dir: 'down' | 'up' | 'top' | 'bottom' }
  | { to: 'content'; type: 'history'; dir: 'back' | 'forward' }
  | { to: 'content'; type: 'execute'; action: Action; approved: boolean; approvedLabel?: string; approvedOption?: string; approvedCtx?: string; approvedDestructive?: boolean; approvedShown?: string; approvedUrl?: string; gen?: string };

export interface SnapshotReply { ok: boolean; gen?: string; text: string; index: SnapshotIndex; elements: number; omitted: number; chars: number; tokens: number; more?: string; detail?: string }

export type OffscreenRequest =
  | { to: 'offscreen'; type: 'load'; modelBase: string; mtpUrl: string; mtpSha256: string; opfs: boolean }
  | { to: 'offscreen'; type: 'generate'; messages: ChatMsg[]; maxNewTokens: number; turbo: boolean; structured?: boolean; jsonMode?: boolean; /** Keep this prompt's state, so a follow-up that extends it reads only what is new. */ keepPage?: boolean; /** Read a page before its task is known: only the part before the task is kept. */ readAhead?: boolean; /** Continue the last reply with this user turn instead of sending messages again. */ continueWith?: string; /** The reply so far, up to an open JSON string: only the rest of that string is written, and text is what it says. */ replyStart?: string }
  | { to: 'offscreen'; type: 'load-picker'; url: string; opfs: boolean }
  | { to: 'offscreen'; type: 'pick'; question: PickQuestion }
  | { to: 'offscreen'; type: 'cancel' }
  | { to: 'offscreen'; type: 'status' };

export interface GenerateReply { ok: boolean; text: string; tokens: number; tps: number; ttftMs: number; ms: number; tau: number | null; stop: string; idsSha256?: string; mode?: string; promptTokens?: number; reusedTokens?: number; systemTokens?: number; draftOff?: string; error?: string }

export interface PickReply { ok: boolean; choice: string; p: number; ms: number; promptTokens?: number; error?: string }

export interface ModelStatus {
  state: 'idle' | 'loading' | 'ready' | 'error';
  phase?: string;
  loaded?: number;
  total?: number;
  fromOpfs?: boolean;
  opfsReused?: string[];
  opfsDownloaded?: string[];
  error?: string;
  adapter?: string;
  loadMs?: number;
  localBytes?: number;
  /** The decision model that picks controls (live voice). The agent works without it. */
  picker?: { state: 'loading' | 'ready' | 'error'; loadMs?: number; bufferMB?: number; error?: string };
}

/** Events the worker streams to the side panel and the bridge. */
export type AgentEvent =
  | { type: 'model'; status: ModelStatus }
  | { type: 'run-start'; runId: string; task: string; tabUrl: string; source: 'panel' | 'bridge' }
  | { type: 'step'; runId: string; step: number; thought: string; action: Action | null; label: string; outcome: string; tps: number; tokens: number; ttftMs: number; repaired: boolean; approvalForced: boolean; detail: string; pick?: { p: number; ms: number } }
  | { type: 'approval'; runId: string; approvalId: string; action: Action; label: string; url: string; source: 'panel' | 'bridge'; destructive: boolean; option?: string; ctx?: string }
  | { type: 'approval-closed'; approvalId: string; approved: boolean }
  | { type: 'run-end'; runId: string; status: string; summary: string }
  | { type: 'bridge'; connected: boolean }
  | LiveEvent;
