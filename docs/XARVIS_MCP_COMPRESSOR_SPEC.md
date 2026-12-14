# Xarvis MCP: page compressor and extensionless mode (spec)

Status: proposal, December 2026. Nothing here is built yet except the benchmark prototypes in `eval/compress/`. Every number below is measured and linked; numbers that are targets say so. Timings vary a little between runs; the linked reports hold the latest run.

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
| Xarvis snapshot today (800 token budget, page order, in view first) | 19/48 | about 541 |
| Tier 0 + Tier 1 lexical, best that fits 400 tokens | 36/48 | at most 400 |
| Tier 0 + Tier 1 lexical, top 25 | 40/48 | median 942 |
| Tier 0 + Tier 1 lexical, top 40 | 42/48 | median 1,472 |
| Tier 1 lexical fused with zero shot fit-0.8b, top 40 | 44/48 | same K, tokens not measured separately |

A gold element counts only when the representation lists that element (or, for an icon or text inside a control, the control around it); a row or a neighboring control in the same row does not count. One gold label (pr-6) was corrected after review; both are disclosed in COMPRESS.md.

What follows from it:

- Today's Xarvis snapshot is too small for heavy pages: it drops 89 to 329 elements per page and loses the target more often than it keeps it. A goal aware cut at 400 tokens keeps 36/48 instead of 19/48. This is the first thing to ship, in extension mode too.
- A deterministic lexical ranker (BM25 plus 4 structural priors, 1.70 ms median per goal) is the right default Tier 1. Compared with the full Playwright snapshot it is 12x smaller at K=25 (median), at 83% recall (40/48) on the first needed element.
- A small local model used zero shot is not a usable Tier 1: fit-0.8b embeddings reach 14/48 at K=15 (BM25: 39/48) and cost about 49 ms per element, 5.6 to 20.1 s per page. A model Tier 1 is worth building only with a trained relevance head, from interaction data on real pages (never MiniWoB++ or these fixtures).
- Targets in the idea ledger that the measurements do not support: Tier 0 under 2 ms (measured 2.9 to 13.0 ms per page), Tier 1 at about 20 ms with a model (measured seconds), and "20x to 50x smaller than @playwright/mcp" as a blanket claim (20x is the median at K=15 with 81% recall; at full recall the full page is needed).

From the MiniWoB++ miss audit ([`eval/MINIWOB_MISSES.md`](../eval/MINIWOB_MISSES.md)): 148 of 186 missed episodes are capability gaps, 0 are budget cuts, 38 are model errors; details and what they demand from the page bundle in section 9.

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
- **CDP mode:** there is no side panel. A destructive step is sent to the MCP client as an elicitation request (`elicitation/create`, MCP 2025-06-18) that shows the element label, its row context and the page URL, and waits for the human's answer. This needs the server to send requests to the client over the same stdio connection, so the bridge's JSON-RPC layer becomes bidirectional (server initiated requests with their own ids, responses matched to them, a timeout that counts as "declined"), and it is used only when the client declared the `elicitation` capability in `initialize`. If the client did not declare it, destructive steps are refused, unless the server was started with `--allow-destructive`, which is printed at startup and recorded in every result. The server never approves on its own.
- CDP mode never attaches to the user's everyday Chrome by default. `--cdp-url ws://127.0.0.1:...` (attach to a browser the user started with remote debugging) is an explicit flag, loopback only, refused for any non loopback address.

## 6. Privacy and network

- The bridge listens only on 127.0.0.1 (WebSocket for the extension, nothing at all in CDP mode besides stdio).
- No model API is called by Xarvis in either mode. Snapshots go to the MCP client and nowhere else; if that client is a cloud model, the snapshot reaches that provider, which the README must say plainly.
- CDP mode: the launched browser goes wherever the task sends it (that is the job). The profile is a temp directory deleted on exit unless `--user-data-dir` is given. DNS over HTTPS is turned off in the profile so lookups go through the system resolver (the benchmarks showed Chrome probing a DoH host otherwise).

## 7. Packaging: `npx xarvis-mcp`

- `package.json` gains `"bin": { "xarvis-mcp": "bridge/cli.mjs" }`. `cli.mjs` parses `--mode auto|cdp|extension` (default `auto`. The extension has no backoff: it tries the bridge at browser startup, at install, and then on a fixed 30 s `chrome.alarms` tick, so a Chrome that is already open finds a freshly started server only at its next tick, up to 30 s later. `auto` therefore waits up to 35 s for the extension when a pairing token exists on this machine (the extension was paired before), and starts CDP mode at once when none exists. It prints which mode it chose and why. `--mode extension` waits without a limit; `--mode cdp` never waits), `--headless`, `--user-data-dir`, `--cdp-url`, `--allow-destructive`, `--print-token`.
- `playwright-core` (pinned; 11 MB in node_modules today, no browser inside) is used only by CDP mode. It is not listed in `optionalDependencies`, which npm installs by default; it is an optional peer dependency (`peerDependenciesMeta: { "playwright-core": { "optional": true } }`) loaded with a dynamic `import()` when CDP mode starts, and a missing package ends with one line telling the user to run `npm i playwright-core`. The browser comes from an existing Chrome for Testing install or `npx playwright-core install chromium`, which the user runs once (the Chrome for Testing 147 app used for these benchmarks is 336 MB on disk). The extension mode keeps its single dependency (`ws`).
- No publish happens as part of this work. Publishing to npm needs the founder's approval.

## 8. Plan and gates

Each step ships only when its gate passes on a clean commit, with a receipt in `eval/receipts/`.

1. **Goal aware snapshot in extension mode.** Tier 0 + Tier 1 in the content script, `goal` and `maxTokens` on `xarvis_snapshot`, the agent loop passes its task as the goal. Gates: `eval/compress` recall within 400 tokens at least 36/48 with the production code; DOM safety 30/30; unit tests pass; MiniWoB++ rerun on the same 92 tasks and seeds with no drop in solved episodes (90/276 for v3.1); E2E Phase A 5/5.
2. **Driver split and CdpDriver.** Gates: parity test (identical snapshot text, both modes, all 8 compression fixtures and the 5 E2E fixtures); DOM safety 30/30 in CDP mode; destructive click without approval refused in CDP mode (test with a client that lacks elicitation); 0 requests from the bridge to anything but 127.0.0.1.
3. **`npx xarvis-mcp` CLI** (local tarball install test only, no publish). Gate: a fresh directory, `npm i <tarball>`, then an MCP client lists tools and snapshots a fixture in CDP mode.
4. **Local model in CDP mode** (`xarvis_run_local_task` without the extension). Gate: E2E Phase A 5/5 in CDP mode, 0 WASM, 0 non loopback requests from the model page.
5. **Trained Tier 1 (research).** Only with relevance labels from real interaction data; must beat BM25 on `eval/compress` paraphrase goals (BM25: 12/16 at K=40) at under 50 ms per page with cached element vectors.

## 9. Evidence from the MiniWoB++ miss audit

From [`eval/MINIWOB_MISSES.md`](../eval/MINIWOB_MISSES.md): of the 186 episodes v3.1 missed, 148 (79.6%) need something Xarvis cannot see or do as built, 0 were cut by the snapshot budget (largest snapshot in any replayed state: 602 of 800 tokens), and 38 (20.4%) are model errors on solvable pages. 87 of the 88 steps where the model named an id that does not exist were in episodes whose needed element had no id at all.

| Gap | Missed episodes it alone blocks | Missed episodes that need it | What the page bundle must add |
|---|---:|---:|---|
| G2 needed page text not in the snapshot | 40 | 61 | visible text near controls, full textarea values, table cells, extract results returned to the model |
| G1 clickable element without an id | 26 | 90 | listener aware indexing (see below) |
| G6 information only in graphics | 5 | 54 | icon and color names, or Tier 2 vision (large) |
| G4 hover, G5 scroll inside an element, G8 multi select, G3 key press, G9 approval on a live row | 3, 3, 1, 0, 0 | 4, 3, 1, 3, 2 | contract actions `hover`, `key`; executor fixes |

The small fixes (everything but G6) make 94 of the 186 missed episodes solvable. On episodes with no gap the model solved 86 of 124 (69.4%), so a rough prior is about 65 more solves; only a rerun measures it. Two cheap fixes outside the gap list: 6 of the 15 stuck model error episodes had two snapshot entries with the same label (a tab and its link), and a time normalizer in `fill` would cover 2 of the 3 enter-time misses.

Two requirements for the shared page bundle follow:

- **Listener aware indexing.** Tier 0's pointer cursor rule, which a content script can apply, covered only 118 of 635 required first stage click targets in the 66 missed G1 episodes. Of the 517 it missed, 379 have no pointer cursor (swatches, tic-tac-toe cells, social icons, + and - spans) and 138 have one inside a parent that also has one, which the rule skips (icons in email rows, tree items). The page scan found all of them by recording listeners. Design:
  - *Recorder.* A script in the page's main world at document_start (extension: a content script with MV3 `world: "MAIN"`; CDP: the same file through `Page.addScriptToEvaluateOnNewDocument`) wraps `EventTarget.prototype.addEventListener` and records elements given click, mousedown, pointerdown or keydown listeners in a `WeakSet` (for a cheap membership test) plus a `Set` of `WeakRef`s (a `WeakSet` cannot be iterated), so recorded elements can still be garbage collected; dead refs are dropped at each snapshot. It writes nothing to the DOM (no attributes, no classes), so page code and mutation observers see no change.
  - *Delegated handlers.* A listener on a container serves its children. The recorder also reads jQuery's delegated selectors (`jQuery._data(el, 'events')`, matched with `jQuery(el).find(selector)`, as the page scan did), React's props (`__reactProps$*` keys with `onClick`), and `onclick` properties, at snapshot time.
  - *Bridge to the isolated world.* The page bundle runs in the isolated world and cannot read the main world's `WeakSet`. At snapshot time it dispatches a `CustomEvent` with a fresh random nonce on `document`; the recorder takes the elements still connected in its `WeakRef` set plus the elements its delegated handler scan finds at that moment (jQuery selectors, React props, `onclick` properties), drops duplicates, and on each one dispatches a second event named with that nonce, with `{ bubbles: true, composed: true }` so it also leaves open shadow roots. The bundle's listener on `document` collects `event.composedPath()[0]`, not `event.target`, which is retargeted to the shadow host for elements inside a shadow root. Elements cross worlds as the same DOM nodes, so nothing is serialized.
  - *Threat model.* The page shares the main world with the recorder and can forge or suppress these answers. A forged answer only adds an entry to the snapshot (an extra candidate, still named by its own text and still classified by `risk.ts`); suppressing answers only drops back to today's behavior. Approvals and destructive checks never depend on the recorder.
  - *CDP fallback.* If the recorder was not installed (a page opened before attach), `DOMDebugger.getEventListeners` on candidate nodes (capped at 2,000 nodes per snapshot), mapped to the bundle's elements by `DOM.resolveNode({ backendNodeId, executionContextId })` into the isolated world.
- **Text, not only controls.** The snapshot today lists controls and headings; 61 missed episodes needed plain text (numbers, a paragraph, a table, a long textarea value). Tier 0 already carries a row or card context per element; production adds short visible text blocks ranked by Tier 1 like elements, and the loop shows `extract` results to the model.
