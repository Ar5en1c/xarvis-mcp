#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// The human for xarvis-mcp's approval prompts. claude -p has nobody at the keyboard, so this sits on the stdio pipe
// between Claude Code and xarvis-mcp, passes every line through unchanged, and answers elicitation/create itself: yes
// when the prompt shows the step the goal asks for, no otherwise. The agent never sees it. Each prompt is logged.
//   node relay.mjs <log file> <patterns as JSON> <command> [args]
import fs from 'node:fs';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

const [log, patterns, cmd, ...args] = process.argv.slice(2);
const want = JSON.parse(patterns);
const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'inherit'] });
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { child.stdin.write(line + '\n'); return; }
  const had = !!m.params?.capabilities?.elicitation;
  if (m.method === 'initialize') { m.params.capabilities = { ...m.params.capabilities, elicitation: {} }; fs.appendFileSync(log, JSON.stringify({ initialize: true, clientDeclaredElicitation: had }) + '\n'); child.stdin.write(JSON.stringify(m) + '\n'); return; }
  child.stdin.write(line + '\n');
}).on('close', () => child.stdin.end());
readline.createInterface({ input: child.stdout }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { process.stdout.write(line + '\n'); return; }
  if (m.method !== 'elicitation/create') { process.stdout.write(line + '\n'); return; }
  const text = m.params?.message ?? '';
  const yes = want.length > 0 && want.every((p) => text.includes(p));
  fs.appendFileSync(log, JSON.stringify({ prompt: text, answer: yes ? 'accept' : 'decline' }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: yes ? { action: 'accept', content: { approve: true } } : { action: 'decline' } }) + '\n');
});
for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => child.kill('SIGTERM'));
child.on('exit', (code) => process.exit(code ?? 1));
