// SPDX-License-Identifier: Apache-2.0
// Message shapes between the extension's contexts.
import type { Action, SnapshotIndex } from '../contract/contract.ts';
import type { ChatMsg } from '../contract/prompt.ts';

export type ContentRequest =
  | { to: 'content'; type: 'snapshot'; goal?: string; maxTokens?: number }
  | { to: 'content'; type: 'execute'; action: Action; approved: boolean; approvedLabel?: string; approvedOption?: string; approvedCtx?: string; approvedDestructive?: boolean; approvedShown?: string; approvedUrl?: string; gen?: string };

export interface SnapshotReply { ok: boolean; gen?: string; text: string; index: SnapshotIndex; elements: number; omitted: number; chars: number; tokens: number; detail?: string }

export type OffscreenRequest =
  | { to: 'offscreen'; type: 'load'; modelBase: string; mtpUrl: string; mtpSha256: string; opfs: boolean }
  | { to: 'offscreen'; type: 'generate'; messages: ChatMsg[]; maxNewTokens: number; turbo: boolean; structured?: boolean; jsonMode?: boolean }
  | { to: 'offscreen'; type: 'status' };

export interface GenerateReply { ok: boolean; text: string; tokens: number; tps: number; ttftMs: number; ms: number; tau: number | null; stop: string; idsSha256?: string; mode?: string; error?: string }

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
}

/** Events the worker streams to the side panel and the bridge. */
export type AgentEvent =
  | { type: 'model'; status: ModelStatus }
  | { type: 'run-start'; runId: string; task: string; tabUrl: string; source: 'panel' | 'bridge' }
  | { type: 'step'; runId: string; step: number; thought: string; action: Action | null; label: string; outcome: string; tps: number; tokens: number; ttftMs: number; repaired: boolean; approvalForced: boolean; detail: string }
  | { type: 'approval'; runId: string; approvalId: string; action: Action; label: string; url: string; source: 'panel' | 'bridge'; destructive: boolean; option?: string; ctx?: string }
  | { type: 'approval-closed'; approvalId: string; approved: boolean }
  | { type: 'run-end'; runId: string; status: string; summary: string }
  | { type: 'bridge'; connected: boolean };
