#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Repo text check: no en or em dash in any tracked or new text file (vendor included). Exit 1 on a hit.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { ROOT } from './lib/paths.mjs';

const DASHES = [String.fromCharCode(0x2013), String.fromCharCode(0x2014)];
const files = execSync('git ls-files --cached --others --exclude-standard', { cwd: ROOT }).toString().split('\n').filter(Boolean);
let text = 0;
const hits = [];
for (const f of files) {
  const buf = fs.readFileSync(path.join(ROOT, f));
  if (buf.includes(0)) continue; // binary
  text++;
  const s = buf.toString('utf8');
  s.split('\n').forEach((line, i) => { if (DASHES.some((d) => line.includes(d))) hits.push(`${f}:${i + 1}`); });
}
console.log(`dash check: ${text} text files, ${hits.length} lines with an en or em dash`);
for (const h of hits) console.log(`  ${h}`);
process.exit(hits.length ? 1 : 0);
