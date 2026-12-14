# Xarvis MCP: page compressor and extensionless mode (spec)

Status: proposal, December 2026. Nothing here is built yet except the benchmark prototypes in `eval/compress/`. Every number below is measured and linked; numbers that are targets say so.

## 1. Goal

One MCP server, `bridge/mcp-server.mjs`, that any MCP client (Claude Code, Codex, Cursor, a local agent) can use in two ways:

1. **Extensionless mode** (`npx xarvis-mcp`): the server starts its own Chrome for Testing through CDP, with a throwaway profile, and drives it. No extension, no pairing. For automation, testing and research on pages that need no login.
2. **Extension mode** (today): the server drives the user's own Chrome through the paired Xarvis extension, so the agent works in tabs where the user is already signed in, and every destructive step waits for the human in the side panel.

Both modes expose the same tools, run the same page code, and return the same snapshot format. The new piece in both is a goal aware snapshot: `xarvis_snapshot({ tab, goal, maxTokens })` returns only the elements that matter for the goal, in a token budget, instead of the whole page.

## 2. What the measurements say

From [`eval/COMPRESS.md`](../eval/COMPRESS.md) (8 offline heavy pages, 48 goals, headless Chrome for Testing on an M1, Qwen3.5 tokens):

| | Gold element kept | Tokens |
|---|---:|---:|
| Playwright AI snapshot (what @playwright/mcp returns), full page | 48/48 | 8,513 to 44,679 per page |
| Xarvis snapshot today (800 token budget, page order, in view first) | 20/48 | about 541 |
| Tier 0 + Tier 1 lexical, best that fits 400 tokens | 35/48 | at most 400 |
| Tier 0 + Tier 1 lexical, top 25 | 39/48 | median 942 |
| Tier 0 + Tier 1 lexical, top 40 | 41/48 | median 1,472 |
| Tier 1 lexical fused with zero shot fit-0.8b, top 40 | 43/48 | median 1,472 |

What follows from it:

- Today's Xarvis snapshot is too small for heavy pages: it drops 89 to 329 elements per page and loses the target more often than it keeps it. A goal aware cut at the same size keeps 35/48 instead of 20/48. This is the first thing to ship, in extension mode too.
- A deterministic lexical ranker (BM25 plus 4 structural priors, 1.7 ms median) is the right default Tier 1. Compared with the full Playwright snapshot it is 12x smaller at K=25 (median), at 81% recall on the first needed element.
- A small local model used zero shot is not a usable Tier 1: fit-0.8b embeddings reach 14/48 at K=15 (BM25: 38/48) and cost about 45 ms per element, 5 to 19 s per page. A model Tier 1 is worth building only with a trained relevance head, from interaction data on real pages (never MiniWoB++ or these fixtures).
- Targets in the idea ledger that the measurements do not support: Tier 0 under 2 ms (measured 2.8 to 12.7 ms per page), Tier 1 at about 20 ms with a model (measured seconds), and "20x to 50x smaller than @playwright/mcp" as a blanket claim (20x is the median at K=15 with 79% recall; at full recall the full page is needed).

From the MiniWoB++ miss audit ([`eval/MINIWOB_MISSES.md`](../eval/MINIWOB_MISSES.md)): 150 of 186 missed episodes are capability gaps, 0 are budget cuts, 36 are model errors; details and what they demand from the page bundle in section 9.

## 3. Architecture

```
MCP client (stdio)
   |
bridge/mcp-server.mjs   tools, snapshot formats, approval policy, audit log
   |
Driver interface        snapshot(tab, goal, maxTokens) / act(action) / extract / status / tabs
   |                                   |
ExtensionDriver (today)            CdpDriver (new)
WebSocket 127.0.0.1:17890,         playwright-core, Chrome for Testing,
HMAC paired extension,             temp profile, CDP isolated world
side panel approvals               approvals through MCP elicitation
   |                                   |
          page code, one bundle, the same in both modes:
          domObserver.ts + actionExecutor.ts (contract v1), tier0, tier1 (rank)
```

- **Driver interface.** `createBridge` today talks only to the extension. It becomes `createBridge({ driver })` with a driver object of five async methods: `snapshot`, `act`, `extract`, `status`, `tabs`. `ExtensionDriver` wraps the current WebSocket code unchanged. `CdpDriver` is new.
- **One page bundle.** The content script code (snapshot, executor, risk classifier) plus Tier 0 and Tier 1 is built once by esbuild into a single IIFE. The extension injects it as today's content script; `CdpDriver` injects the same file into a CDP isolated world (`Page.createIsolatedWorld`), so page scripts cannot see or patch it, and so both modes behave identically. A parity test asserts identical snapshot text for the same page in both modes.
- **Tier 0 in production** adds listener aware indexing and visible text blocks (section 9) and replaces the candidate pass of `domObserver.ts` (it already walks open shadow roots); it adds the occlusion flag and keeps everything the contract needs (kind, label, state, value, options, risk). Its output feeds the existing formatter, so the model contract stays v1 when no goal is given.
- **Tier 1** runs in the page bundle (pure JavaScript, no model): rank by goal, then fill the budget. Always kept regardless of rank: open dialogs and their controls, alerts and status lines, the focused element, and covered elements are marked `covered` (and ranked down) rather than hidden.

## 4. Tools

Existing tools keep their names and arguments. Changes:

```jsonc
// xarvis_snapshot
{ "tab": "substring of the URL (optional)",
  "goal": "what the agent is about to do (optional)",
  "maxTokens": 800,            // 200 to 4000
  "format": "text" }           // "text" (contract v1 lines, today's format) or "json" (one object per element)
// returns
{ "url": "...", "title": "...", "text": "...", "elements": 23, "total": 352,
  "omitted": 329, "ranked": true, "tokens": 788, "gen": "snapshot token" }
```

- Without `goal`, the cut is today's (alerts, then in view, then page order). With `goal`, Tier 1 picks. Ids are `e1..eN` over the elements returned, bound to that snapshot's `gen` as today; `xarvis_act` refuses ids from an older snapshot.
- `omitted` tells the client how much it is not seeing, so it can call again with a different goal or a larger budget. No silent truncation.
- New `xarvis_tabs` lists tabs (CDP mode: pages of its own browser; extension mode: the user's tabs, URLs and titles only).
- `xarvis_run_local_task` needs the local model. Extension mode: unchanged. CDP mode, phase 2: the engine runs in a page of the launched browser served from 127.0.0.1 (the same offscreen code, WebGPU, weights from the local model server), so no extension is needed for it either.

## 5. Safety and approvals

- The destructive classifier (`risk.ts`, contract v1 rules) runs in the page in both modes, the same code.
- **Extension mode:** unchanged. A destructive step waits for the human in the side panel; nothing on the MCP side can approve it.
- **CDP mode:** there is no side panel. A destructive step is sent to the MCP client as an elicitation request (`elicitation/create`, MCP 2025-06-18) that shows the element label, its row context and the page URL, and waits for the human's answer. If the client does not support elicitation, destructive steps are refused, unless the server was started with `--allow-destructive`, which is printed at startup and recorded in every result. The server never approves on its own.
- CDP mode never attaches to the user's everyday Chrome by default. `--cdp-url ws://127.0.0.1:...` (attach to a browser the user started with remote debugging) is an explicit flag, loopback only, refused for any non loopback address.

## 6. Privacy and network

- The bridge listens only on 127.0.0.1 (WebSocket for the extension, nothing at all in CDP mode besides stdio).
- No model API is called by Xarvis in either mode. Snapshots go to the MCP client and nowhere else; if that client is a cloud model, the snapshot reaches that provider, which the README must say plainly.
- CDP mode: the launched browser goes wherever the task sends it (that is the job). The profile is a temp directory deleted on exit unless `--user-data-dir` is given. DNS over HTTPS is turned off in the profile so lookups go through the system resolver (the benchmarks showed Chrome probing a DoH host otherwise).

## 7. Packaging: `npx xarvis-mcp`

- `package.json` gains `"bin": { "xarvis-mcp": "bridge/cli.mjs" }`. `cli.mjs` parses `--mode auto|cdp|extension` (default `auto`: extension if a paired extension connects within 3 s, else CDP), `--headless`, `--user-data-dir`, `--cdp-url`, `--allow-destructive`, `--print-token`.
- `playwright-core` (pinned; 11 MB in node_modules today, no browser inside) becomes an optional dependency used only by CDP mode. The browser comes from an existing Chrome for Testing install or `npx playwright-core install chromium`, which the user runs once (the Chrome for Testing 147 app used for these benchmarks is 336 MB on disk). The extension mode keeps its single dependency (`ws`).
- No publish happens as part of this work. Publishing to npm needs the founder's approval.

## 8. Plan and gates

Each step ships only when its gate passes on a clean commit, with a receipt in `eval/receipts/`.

1. **Goal aware snapshot in extension mode.** Tier 0 + Tier 1 in the content script, `goal` and `maxTokens` on `xarvis_snapshot`, the agent loop passes its task as the goal. Gates: `eval/compress` recall within 400 tokens at least 35/48 with the production code; DOM safety 30/30; unit tests pass; MiniWoB++ rerun on the same 92 tasks and seeds with no drop in solved episodes (90/276 for v3.1); E2E Phase A 5/5.
2. **Driver split and CdpDriver.** Gates: parity test (identical snapshot text, both modes, all 8 compression fixtures and the 5 E2E fixtures); DOM safety 30/30 in CDP mode; destructive click without approval refused in CDP mode (test with a client that lacks elicitation); 0 requests from the bridge to anything but 127.0.0.1.
3. **`npx xarvis-mcp` CLI** (local tarball install test only, no publish). Gate: a fresh directory, `npm i <tarball>`, then an MCP client lists tools and snapshots a fixture in CDP mode.
4. **Local model in CDP mode** (`xarvis_run_local_task` without the extension). Gate: E2E Phase A 5/5 in CDP mode, 0 WASM, 0 non loopback requests from the model page.
5. **Trained Tier 1 (research).** Only with relevance labels from real interaction data; must beat BM25 on `eval/compress` paraphrase goals (BM25: 12/16 at K=40) at under 50 ms per page with cached element vectors.

## 9. Evidence from the MiniWoB++ miss audit

From [`eval/MINIWOB_MISSES.md`](../eval/MINIWOB_MISSES.md): of the 186 episodes v3.1 missed, 150 (80.6%) need something Xarvis cannot see or do as built, 0 were cut by the snapshot budget (largest snapshot in any replayed state: 602 of 800 tokens), and 36 (19.4%) are model errors on solvable pages. 87 of the 88 steps where the model named an id that does not exist were in episodes whose needed element had no id at all.

| Gap | Missed episodes it alone blocks | Missed episodes that need it | What the page bundle must add |
|---|---:|---:|---|
| G1 clickable element without an id | 38 | 95 | listener aware indexing (see below) |
| G2 needed page text not in the snapshot | 38 | 50 | visible text near controls, full textarea values, table cells, extract results returned to the model |
| G6 information only in graphics | 6 | 54 | icon and color names, or Tier 2 vision (large) |
| G4 hover, G5 scroll inside an element, G7 time input format, G3 key press | 3, 3, 2, 0 | 3, 3, 2, 3 | contract actions `hover`, `key`; executor fixes |

The small fixes (everything but G6) make 96 of the 186 missed episodes solvable; whether the model then solves them needs a rerun.

Two requirements for the shared page bundle follow:

- **Listener aware indexing.** Tier 0's pointer cursor rule, which a content script can apply, covered only 118 of 638 required click targets on those pages (text links, email rows, submit divs, cards yes; icon spans, tree items, + and - controls no). The page scan found all of them by recording listeners. Extension mode: register a small recorder in the page's main world at document_start (MV3 `world: "MAIN"`) that marks elements given click, mousedown or keydown listeners; CDP mode: `DOMDebugger.getEventListeners`. Both feed the same Tier 0 flag.
- **Text, not only controls.** The snapshot today lists controls and headings; 50 missed episodes needed plain text (numbers, a paragraph, a table, a long textarea value). Tier 0 already carries a row or card context per element; production adds short visible text blocks ranked by Tier 1 like elements, and the loop shows `extract` results to the model.
