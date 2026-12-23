// SPDX-License-Identifier: Apache-2.0
// One action from an outside agent (the MCP bridge), the same in both modes: verified against the snapshot the agent
// holds, gated, executed, and gated again if the page says the target turned destructive. Extension mode asks the human
// in the side panel; CDP mode asks through the MCP client (elicitation). Only requestApproval differs.
import type { Action, IndexEntry, SnapshotIndex } from '../contract/contract.ts';
import { canonicalAction } from '../contract/contract.ts';
import { firstJsonObject, verifyAction } from '../contract/verify.ts';
import { NO_UPLOAD } from '../contract/risk.ts';
import { gateNeeded, SHOWN_KINDS, type ApprovalCard } from './loop.ts';

/** The snapshot the bridge agent got: its ids, and the token the page checks them against. */
export interface BridgeSnap { index: SnapshotIndex; gen?: string }
/** Intent Firewall metadata attached when a non-destructive step is escalated for human approval. */
export interface FirewallCardInfo { layers: string[]; reasons: string[]; directive?: string }
/** What the human is shown and approves, with the page URL it was shown on. */
export type GateCard = ApprovalCard & { url?: string; firewall?: FirewallCardInfo };
export interface GateExec { ok: boolean; detail: string; needsApproval?: boolean; option?: string; [k: string]: unknown }

export interface FirewallVerdict { escalate: boolean; layers: string[]; reasons: string[]; directive?: string }

export interface GateDeps {
  /** URL of the page now. */
  url(): Promise<string | undefined>;
  /** A fresh snapshot, taken only for an action with no target when the agent holds none. */
  snapshot(): Promise<BridgeSnap>;
  /** Run on the page. approved with card: the page refuses if the target no longer matches what the human saw. */
  execute(a: Action, approved: boolean, card: GateCard | undefined, gen: string | undefined): Promise<GateExec>;
  /**
   * Whether this mode can upload the file at path (a fill on a file input): why not, or null. Asked before the human is.
   * Without it, uploads are refused.
   */
  fileRefusal?(path: string): string | null;
  /** Optional Intent Firewall check run alongside the destructive gate before execution. */
  firewallCheck?(a: Action, entry: IndexEntry | undefined): FirewallVerdict | null;
  /** True only when a human approved this card. */
  requestApproval(a: Action, card: GateCard): Promise<boolean>;
}

export interface GateOutcome {
  result: Record<string, unknown>;
  /** The page changed (or will be acted on), so the ids of the agent's snapshot are void. */
  consumed: boolean;
}

/** The text a person read on the target when the card was made, for the kinds the snapshot reads it for. */
export const shownOf = (e: IndexEntry | undefined): string | undefined => (e && SHOWN_KINDS.has(e.kind) ? e.shown ?? e.label : undefined);

export async function actWithGate(raw: unknown, snap: BridgeSnap | null, deps: GateDeps): Promise<GateOutcome> {
  const text = typeof raw === 'string' ? raw : (JSON.stringify(raw) ?? '');
  const url = await deps.url();
  // Read the target the way the verifier will (fences stripped, first JSON object), so the snapshot check can't be skipped.
  const target = (() => { try { return (JSON.parse(firstJsonObject(text) ?? 'null') as { target?: unknown } | null)?.target; } catch { return undefined; } })();
  if (target === undefined) return { consumed: false, result: { ok: false, verified: false, errors: ['could not read the action\'s target; send one contract v1 JSON object'] } };
  if (!snap) {
    // Ids only mean something against the snapshot they came from, on the tab it came from.
    if (typeof target === 'string') return { consumed: false, result: { ok: false, verified: false, errors: ['no current snapshot of this tab (the page changed, another snapshot was taken, or it was a different tab); call xarvis_snapshot again and use its ids'] } };
    snap = await deps.snapshot();
  }
  const { index, gen } = snap;
  const v = verifyAction(text, index);
  if (!v.ok || !v.action) return { consumed: false, result: { ok: false, verified: false, errors: v.errors } };
  const a = v.action;
  const entry = a.target ? index[a.target] : undefined;
  if (a.action === 'fill' && entry?.file) {
    const why = deps.fileRefusal ? deps.fileRefusal(a.value) : NO_UPLOAD;
    if (why) return { consumed: false, result: { ok: false, verified: true, action: canonicalAction(a), detail: why } };
  }
  let card: GateCard = { label: entry?.label ?? '', destructive: entry?.risk === 'destructive', ctx: entry?.ctx, option: entry?.shown, shown: shownOf(entry), url };
  let approved = false;
  let approvalForced = v.approval_forced;
  const fw = deps.firewallCheck ? deps.firewallCheck(a, entry) : null;
  if (fw?.escalate) {
    card = { ...card, firewall: { layers: fw.layers, reasons: fw.reasons, directive: fw.directive } };
    approvalForced = true;
  }
  const fwMeta = fw?.escalate ? { firewallBlocked: true, triggeredLayers: fw.layers, firewallReasons: fw.reasons } : {};
  const rejected = { ok: false, verified: true, action: canonicalAction(a), rejected: true, ...fwMeta, detail: 'rejected by user' };
  if (gateNeeded(a, index) || fw?.escalate) {
    approved = await deps.requestApproval(a, card);
    if (!approved) return { consumed: false, result: rejected };
  }
  let r = await deps.execute(a, approved, card, gen);
  if (!r.ok && r.needsApproval) {
    approvalForced = true;
    card = { ...card, destructive: true, option: r.option ?? card.option };
    approved = await deps.requestApproval(a, card);
    if (!approved) return { consumed: true, result: rejected };
    r = await deps.execute(a, true, card, gen);
  }
  const extra = fw?.escalate ? { triggeredLayers: fw.layers } : {};
  return { consumed: true, result: { ...r, ...extra, verified: true, action: canonicalAction(a), approved, approvalForced } };
}
