// SPDX-License-Identifier: Apache-2.0
// Local paths shared by the scripts. Weights are read where they already live; nothing is copied.
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const MODEL_DIR = process.env.XARVIS_MODEL_DIR
  ?? path.join(os.homedir(), 'MyProjects/youxai-moonshot-lab/youxai-dom-2b/receipts/run_v3_1/g32-v140k');
/** SHA-256 of model.safetensors in the default folder (youxai-dom-2b v3.1). */
export const DEFAULT_MODEL_SHA256 = '29631b896a736a1465716b2f36a02e1dcbfe27d473fb9e0513f5ec594f86edd0';
// Base Qwen3.5-2B, 4-bit purrview-g32 with a 140,189 token vocabulary (GPTQ rows from the v64k export, the rest RTN),
// for the MiniWoB++ comparison. Its vocab_keep.json differs from the youxai-dom-2b exports; the 16K MTP head still
// attaches and outputs stay exact (drafts are verified). Its measured acceptance is in the MiniWoB++ speed probe.
export const BASE_QWEN_DIR = path.join(os.homedir(), 'MyProjects/gemma4-webgpu-engine/.claude/worktrees/consolidate/weights/qwen3.5-2b-g32-d8-v140k');
// The pre-training baseline, for comparison runs: XARVIS_MODEL_DIR=<this path>.
export const BASELINE_MODEL_DIR = path.join(os.homedir(), 'MyProjects/youxai-moonshot-lab/youxai-apply-2b/receipts/colab_distill_v2/g32-v140k');
export const MTP_FILE = process.env.XARVIS_MTP_FILE
  ?? path.join(os.homedir(), 'MyProjects/youxai-moonshot-lab/native-mtp-chrome-demo/weights/mtp-q4-hot16k.safetensors');
export const MTP_SHA256 = '034563b4ec7dfcc89040cf872722b9231e0f74e39f2b31791c93feb1ff8e6590';
/** Liquid's d1-2B (LFM Open License), the control picker of live voice. Optional: without the file the agent plans every step itself. */
export const PICK_FILE = process.env.XARVIS_PICK_FILE ?? path.join(os.homedir(), 'MyProjects/youxai-moonshot-lab/live-voice-models/d1/d1-2B-Q4_K_M.gguf');
export const PORTS = { bridge: 17890, model: 17891, fixtures: 17892 };
