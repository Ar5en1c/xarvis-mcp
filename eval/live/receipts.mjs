// SPDX-License-Identifier: Apache-2.0
// Copies the runs a report cites from eval/out (ignored by git) to eval/receipts. node eval/live/receipts.mjs <date> <file> [file ...]
import fs from 'node:fs'; import path from 'node:path'; import { ROOT } from '../../scripts/lib/paths.mjs';
const [date, ...files] = process.argv.slice(2);
for (const f of files) { const to = `eval/receipts/${date}-${path.basename(f)}`; const d = JSON.parse(fs.readFileSync(path.join(ROOT, 'eval/out', f), 'utf8')); fs.writeFileSync(path.join(ROOT, to), JSON.stringify(d)); console.log(to, fs.statSync(path.join(ROOT, to)).size); }
