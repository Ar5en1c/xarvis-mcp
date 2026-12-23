#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Build the standalone xarvis-mcp npm package into dist/xarvis-mcp:
//   cli.mjs            bridge/cli.mjs bundled for Node (mcp-server, CdpDriver, the shared action gate and contract)
//   page/content.js    the extension's content script, run in a CDP isolated world in CDP mode
//   page/recorder.js   the extension's main world listener recorder
//   extension-id.json  the pinned extension origin for extension mode
// plus package.json, README.md, LICENSE and NOTICE. Runtime dependencies stay external and pinned: ws, playwright-core.
// --pack also runs npm pack into dist/ and prints the tarball name.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { ROOT } from './lib/paths.mjs';

const OUT = path.join(ROOT, 'dist/xarvis-mcp');
const root = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const pin = (name) => {
  const v = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', name, 'package.json'), 'utf8')).version;
  const want = root.dependencies?.[name] ?? root.devDependencies?.[name];
  if (want !== v) throw Error(`${name}: package.json pins ${want}, node_modules has ${v}`);
  return v;
};

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'page'), { recursive: true });

await build({
  entryPoints: [path.join(ROOT, 'bridge/cli.mjs')], outfile: path.join(OUT, 'cli.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node22',
  external: ['ws', 'playwright-core'], legalComments: 'none', logLevel: 'warning', // esbuild keeps cli.mjs's own #! line
});
if (!fs.readFileSync(path.join(OUT, 'cli.mjs'), 'utf8').startsWith('#!/usr/bin/env node\n')) throw Error('cli.mjs lost its #! line');
// The page code, built exactly as the extension builds it (scripts/build.mjs --minify).
const page = { bundle: true, target: 'chrome121', minify: true, sourcemap: false, legalComments: 'none', logLevel: 'warning', format: 'iife' };
await build({ ...page, entryPoints: [path.join(ROOT, 'extension/src/content/index.ts')], outfile: path.join(OUT, 'page/content.js') });
await build({ ...page, entryPoints: [path.join(ROOT, 'extension/src/content/recorder.ts')], outfile: path.join(OUT, 'page/recorder.js') });
fs.chmodSync(path.join(OUT, 'cli.mjs'), 0o755);
fs.copyFileSync(path.join(ROOT, 'bridge/extension-id.json'), path.join(OUT, 'extension-id.json'));
fs.copyFileSync(path.join(ROOT, 'bridge/README.md'), path.join(OUT, 'README.md'));
fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(OUT, 'LICENSE'));
fs.copyFileSync(path.join(ROOT, 'NOTICE'), path.join(OUT, 'NOTICE'));

const pkg = {
  name: 'xarvis-mcp',
  version: root.version,
  description: 'MCP server for browser agents: compact, goal aware page snapshots (contract v1) and deterministic DOM actions, with destructive steps put to the human through MCP elicitation.',
  license: root.license,
  author: root.author,
  // The MCP Registry lists an npm server only if this equals the name in its server.json, letter case included. The part
  // before the slash has to be io.github. plus the GitHub login as GitHub writes it.
  mcpName: 'io.github.Ar5en1c/xarvis-mcp',
  repository: { type: 'git', url: 'git+https://github.com/Ar5en1c/xarvis-mcp.git' },
  homepage: 'https://github.com/Ar5en1c/xarvis-mcp#readme',
  bugs: { url: 'https://github.com/Ar5en1c/xarvis-mcp/issues' },
  type: 'module',
  bin: { 'xarvis-mcp': 'cli.mjs' },
  files: ['cli.mjs', 'page/', 'extension-id.json', 'README.md', 'LICENSE', 'NOTICE'],
  engines: { node: root.engines.node },
  dependencies: { ws: pin('ws'), 'playwright-core': pin('playwright-core') },
  keywords: ['mcp', 'browser', 'agent', 'snapshot', 'chrome', 'cdp', 'elicitation'],
};
fs.writeFileSync(path.join(OUT, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');

const sizes = Object.fromEntries(['cli.mjs', 'page/content.js', 'page/recorder.js'].map((f) => [f, fs.statSync(path.join(OUT, f)).size]));
let tarball = null;
if (process.argv.includes('--pack')) {
  const out = execFileSync('npm', ['pack', '--json', '--pack-destination', path.join(ROOT, 'dist')], { cwd: OUT, encoding: 'utf8' });
  const info = JSON.parse(out)[0];
  tarball = { file: path.join('dist', info.filename), size: info.size, unpackedSize: info.unpackedSize, files: info.files.map((f) => f.path).sort() };
}
console.log(JSON.stringify({ out: path.relative(ROOT, OUT), version: pkg.version, dependencies: pkg.dependencies, sizes, tarball }, null, 2));
