// SPDX-License-Identifier: Apache-2.0
// Local paths shared by the scripts. Weights are read where they already live; nothing is copied.
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const MODEL_DIR = process.env.XARVIS_MODEL_DIR
  ?? path.join(os.homedir(), 'MyProjects/youxai-moonshot-lab/youxai-dom-2b/receipts/run_v1/g32-v140k');
// The pre-training baseline, for comparison runs: XARVIS_MODEL_DIR=<this path>.
export const BASELINE_MODEL_DIR = path.join(os.homedir(), 'MyProjects/youxai-moonshot-lab/youxai-apply-2b/receipts/colab_distill_v2/g32-v140k');
export const MTP_FILE = process.env.XARVIS_MTP_FILE
  ?? path.join(os.homedir(), 'MyProjects/youxai-moonshot-lab/native-mtp-chrome-demo/weights/mtp-q4-hot16k.safetensors');
export const MTP_SHA256 = '034563b4ec7dfcc89040cf872722b9231e0f74e39f2b31791c93feb1ff8e6590';
export const PORTS = { bridge: 17890, model: 17891, fixtures: 17892 };
