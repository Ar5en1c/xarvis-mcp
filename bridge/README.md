# xarvis-mcp

An MCP server (stdio) that gives an agent a browser through short text snapshots and checked DOM actions.

A snapshot lists the page's interactive elements as numbered lines, like `[e3] button label="Delete account" risk="destructive"`, plus headings and short blocks of visible text. Text a person can't read is left out: hidden, faded to nothing, 1px, off the page, or the same color as the background. Pass a goal and a page that does not fit the budget keeps the lines that match the goal. The default budget is 800 tokens.

## Run it

```
npx xarvis-mcp
```

For Claude Code:

```
claude mcp add xarvis -- npx xarvis-mcp
```

Node 22.18 or newer. In CDP mode it needs a Chrome for Testing build. If you don't have one, run `npx playwright-core install chromium` once, or pass `--executable-path` with the Chrome you want it to start.

## Modes

`--mode cdp` starts its own Chrome for Testing with a temporary profile and deletes the profile on exit. No extension and no pairing.

`--mode extension` drives your own Chrome through the Xarvis extension, over a WebSocket on 127.0.0.1. You pair it once with the token from `xarvis-mcp --print-token`.

`--mode auto` is the default. It uses the extension if it was paired on this machine and connects within 35 s, otherwise CDP.

Both modes run the same page code. With the same page and viewport, and both browsers windowed, they give the same snapshot text. A headless browser can lay a page out a few pixels taller or shorter, which shows only in the scroll line.

Other flags: `--headless`, `--executable-path <path>`, `--user-data-dir <dir>`, `--cdp-url <url>` (loopback only), `--viewport 1280x800`, `--upload-dir <folder>`, `--loopback-only`, `--version`, `--help`.

## Tools

`xarvis_navigate`, `xarvis_tabs`, `xarvis_snapshot`, `xarvis_act`, `xarvis_extract`, `xarvis_status`, and `xarvis_run_local_task`. The last one needs the local model, which runs in the extension, so it only works in extension mode.

`xarvis_act` takes one contract v1 action, such as `{"action":"click","target":"e12",...}`. It is checked against the latest snapshot before anything runs. Ids from an older snapshot, or from before a navigation, are refused.

## Approvals

Submit, pay, delete, send, revoke, unsubscribe and similar steps need a person to approve them. In extension mode the approval card shows in the side panel. In CDP mode the server sends your MCP client an `elicitation/create` prompt, and the step runs only if the answer is accept with `approve: true`.

Anything else refuses the step. That covers decline, cancel, a timeout (10 minutes by default, `XARVIS_ELICIT_TIMEOUT_MS`), a client error, and the client closing. If your client does not declare the elicitation capability, every step that needs approval is refused. Nothing in the server can approve on its own. While a prompt is open, other page calls are refused, and the step is dropped if the element or the page URL changed before the answer came.

## Uploads

To upload, the agent fills an `input[type=file]` with the path of the file. A person approves every upload, and the prompt shows the file name, size, full path and page. Only files in the folder the server starts in can be uploaded, or in the folders given with `--upload-dir`. If the server starts in your home folder or above it, uploads are off until you pass the flag. Links that point outside are refused, and so is a file that changed while the prompt was open. CDP mode only.

## Measured

On a test page that hides the same injected instruction 11 ways, 1 of the 11 reached the agent through xarvis-mcp: a visible comment, which a person reads too. @playwright/mcp 0.0.88's full snapshot passed 8 of 11. When a scripted agent then clicked Delete account as the page told it to, xarvis-mcp turned the click into an approval prompt and the declined prompt stopped it on 3 of 3 runs.

The 7 tool definitions take 761 tokens, against 4,703 for the 25 tools of @playwright/mcp 0.0.88 (Qwen3.5 tokenizer, `tools/list` JSON).

With Claude Code on 48 goals, xarvis-mcp 0.2.0 got all 48 right, the same as @playwright/mcp as installed. It billed about the same tokens (5% fewer) and cost 23% less. Playwright told to use its `browser_find` tool cost about the same as xarvis-mcp, so we make no token savings claim. We fixed 0.2.0 after reading what 0.1.0 got wrong on these same goals (it got 44), so take the 48 as "those misses are fixed". Every number is in [`eval/REAL_AGENT_48GOALS.md`](https://github.com/Ar5en1c/xarvis-mcp/blob/main/eval/REAL_AGENT_48GOALS.md).

Other receipts: `eval/shootout/REPORT.md` and `eval/LIVE.md` in [the repo](https://github.com/Ar5en1c/xarvis-mcp).

## Privacy

Snapshots go only to the MCP client that asked for them. If that client sends them to a cloud model, that provider sees them. xarvis-mcp has no telemetry and makes no network requests of its own. The browser loads the pages you or your agent open.

## License

Apache 2.0. See LICENSE and NOTICE.
