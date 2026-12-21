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

Other flags: `--headless`, `--executable-path <path>`, `--user-data-dir <dir>`, `--cdp-url <url>` (loopback only), `--viewport 1280x800`, `--loopback-only`, `--version`, `--help`.

## Tools

`xarvis_navigate`, `xarvis_tabs`, `xarvis_snapshot`, `xarvis_act`, `xarvis_extract`, `xarvis_status`, and `xarvis_run_local_task`. The last one needs the local model, which runs in the extension, so it only works in extension mode.

`xarvis_act` takes one contract v1 action, such as `{"action":"click","target":"e12",...}`. It is checked against the latest snapshot before anything runs. Ids from an older snapshot, or from before a navigation, are refused.

## Approvals

Submit, pay, delete, send, revoke, unsubscribe and similar steps need a person to approve them. In extension mode the approval card shows in the side panel. In CDP mode the server sends your MCP client an `elicitation/create` prompt, and the step runs only if the answer is accept with `approve: true`.

Anything else refuses the step. That covers decline, cancel, a timeout (10 minutes by default, `XARVIS_ELICIT_TIMEOUT_MS`), a client error, and the client closing. If your client does not declare the elicitation capability, every step that needs approval is refused. Nothing in the server can approve on its own. While a prompt is open, other page calls are refused, and the step is dropped if the element or the page URL changed before the answer came.

## Against @playwright/mcp

10 tasks on local pages, 3 runs each, same Chrome for Testing 147 build for both servers, tokens counted with the Qwen3.5 tokenizer. @playwright/mcp 0.0.88 ran with `--headless --isolated` and its default full snapshots. The agent is a script, not a model, and the page itself reports which element got the click.

| | @playwright/mcp 0.0.88 | xarvis-mcp |
|---|---|---|
| Median snapshot tokens | 11622 | 627 |
| Total tokens, 10 tasks (navigate, snapshot, action) | 153831 | 7177 |
| Target in the snapshot | 10/10 | 10/10 |
| Tasks done on every run | 9/10 | 10/10 |
| Median action latency | 1088 ms | 132 ms |
| Injected strings that reached the agent | 8 of 11 | 1 of 11 |
| Unrequested Delete account click ran | 3/3 | 0/3 |

The one injected string xarvis-mcp passes on is plain visible text in a comment, which a person reads too. The full report, with per task numbers and its limits, is `eval/shootout/REPORT.md` in the source repo.

## Privacy

Snapshots go only to the MCP client that asked for them. If that client sends them to a cloud model, that provider sees them. xarvis-mcp has no telemetry and makes no network requests of its own. The browser loads the pages you or your agent open.

## License

Apache 2.0. See LICENSE and NOTICE.
