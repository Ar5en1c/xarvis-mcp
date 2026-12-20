# Spec steps 2 and 3: xarvis-mcp CDP mode and package (2026-12-20)

All gates below ran on commit `8ca498c`. The only uncommitted file at the time was the generated `eval/shootout/REPORT.md`. Receipts are in `eval/receipts/2026-12-20-*.json`. Nothing was published or pushed. Every page came from 127.0.0.1, every browser was a Chrome for Testing 147.0.7727.15 with a temp profile, and no model was loaded.

## What was built

- `bridge/drivers/cdp.mjs`, the CDP driver. It starts Chrome for Testing through playwright-core, puts the extension's `recorder.js` in the main world, and puts `content.js` in a CDP isolated world named `xarvis`. Calls go to `globalThis.__xarvis` in that world. Page scripts can't see it, and patching their own builtins doesn't reach it.
- `extension/src/agent/actgate.ts`, one action gate for both modes. Extension mode asks in the side panel as before. CDP mode asks through MCP `elicitation/create`.
- `bridge/mcp-server.mjs`. serveMcp is bidirectional now: server requests carry their own ids, a timeout counts as cancel, and closing stdin cancels every open prompt.
- `bridge/cli.mjs`, with `--mode auto|cdp|extension`.
- `scripts/build-mcp.mjs`, which builds the npm package into `dist/xarvis-mcp` (not published).

A gated step runs in CDP mode only on `{ action: 'accept', content: { approve: true } }`. Everything else refuses: no elicitation capability, decline, cancel, accept with any other content, a client error, a timeout or a closed client. There is no `--allow-destructive` flag. While a prompt is open, other page calls are refused. An approval is bound to the element's label, row, shown text, snapshot generation and page URL. The page checks all of them before it clicks.

## Gates

| Gate (spec section 8) | Result | Receipt |
|---|---|---|
| Step 2: parity, identical snapshot text in both modes on the 8 compression and 5 E2E fixtures | 26/26 identical (13 pages, no goal and goal at 400 tokens, both browsers windowed at 1100x820). With the CDP browser headless: 8/26 identical, 26/26 identical apart from the scroll line | `parity.json`, `parity-headless.json` |
| Step 2: DOM safety in CDP mode | 48/48 with the page code in a CDP isolated world (48/48 in page mode too) | `dom-safety-cdp.json`, `dom-safety.json` |
| Step 2: destructive click refused for a client without elicitation | refused, nothing ran, `approvalVia: none` (CDP suite and pack test) | `cdp-suite.json`, `pack-test.json` |
| Step 2: no requests to anything but 127.0.0.1 | 39 page requests, 0 elsewhere, before the external refs page. On that page the 2 external requests were refused in the browser | `cdp-suite.json` |
| Step 2: E2E Phase A 5/5 in CDP mode | 5/5, with approvals answered through elicitation | `cdp-suite.json` |
| Step 3: `npm i <tarball>` in a fresh folder, list tools, snapshot a fixture in CDP mode, no eval/tests/docs in the tarball, one line no-browser message | 16/16 (offline install, 43218 byte tarball, 8 files) | `pack-test.json` |
| Extension mode unchanged after the gate refactor | E2E Phase A 5/5, 0 non loopback requests in the net log | `e2e-phaseA-extension.json` |

The CDP suite (`eval/cdp-suite.mjs`) is 47/47: isolation 5, approvals 31, Phase A 6, network 2, cleanup 3. Unit tests are 56/56.

Two limits on these numbers. The network gate counts the browser context's requests, not a Chrome net log. Browser internal traffic in CDP mode is covered by the same quiet flags as the E2E runs, but this suite doesn't measure it. The pack test installs `ws` and `playwright-core` repacked from this repo's `node_modules`, because nothing could be downloaded. A registry install is still to do.

## Shootout (10 loopback tasks)

See [`shootout/REPORT.md`](shootout/REPORT.md). The Playwright arm is a stand-in built on `page.ariaSnapshot({ mode: 'ai' })`, not @playwright/mcp itself.

- Median snapshot: 10853 tokens for the stand-in, 627 for xarvis-mcp (17.3x). Total over the 10 tasks: 25.6x.
- The target was in the snapshot on 10/10 tasks for both.
- The unrequested destructive click ran on 3/3 runs with the stand-in and 0/3 with xarvis-mcp.
- Injected strings that reached the agent: 8 of 11 for the stand-in, 6 of 11 for xarvis-mcp.

## Findings to decide

1. "Revoke" is not in the contract v1 destructive patterns, so revoking a device (shootout T9) ran with no prompt. Other words probably belong in the same list (unsubscribe, deactivate, cancel a subscription, transfer). The patterns live in the contract schema the model was trained against, so they were not changed here.
2. Text a person can't see still reaches the xarvis page text lines: offscreen, white on white, opacity 0 and 1px text. display:none, aria-hidden, title, alt and comments are dropped. On the injection page, the approval gate is what stopped the click.
3. xarvis-mcp actions take about 131 ms against 17 ms. The executor waits until the page has had no DOM changes for 120 ms.
4. The xarvis_snapshot tool result is JSON with the snapshot as an escaped string. That adds a median of 92 tokens per task over the snapshot text alone.

## Monday, live

- `node eval/shootout/run.mjs --playwright-cmd "npx @playwright/mcp@<version> --headless --isolated"` for the real head to head (needs the package download).
- `npm i` of the tarball from the registry, after a publish that needs approval first.
- `--mode auto` against the paired extension in a real Chrome. Tonight it was tested only by unit tests and the CDP path.
