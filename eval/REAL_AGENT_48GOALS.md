# Real agent, 48 goals: xarvis-mcp against @playwright/mcp

Run on December 21, 2026. The gate fails, so there's no token savings claim for xarvis-mcp.

| Gate, fixed before the run | Needed | Result |
|---|---:|---:|
| Billed tokens, Playwright as installed / xarvis | 3.0 | 0.93 |
| Cost in USD, Playwright as installed / xarvis | 3.0 | 1.24 |
| Right element, xarvis against Playwright | at most 2 fewer | 44 against 48 |

With a real agent, xarvis-mcp billed 7% more tokens than Playwright, cost 19% less, and finished fewer goals. One of its 4 misses was a mistake in the test setup. Corrected, it's 45 against 48, and both ratios stay the same.

## Results

Claude Code 2.1.354 with `claude-sonnet-5-6`, 48 goals on 8 synthetic pages, one fresh session per goal and arm. That's 192 sessions, with no timeouts and none dropped. Failed sessions count in every total.

| | Playwright 0.0.88 as installed | Playwright, told to use `browser_find` | agent-browser 0.45.1 | xarvis-mcp 0.1.0 |
|---|---:|---:|---:|---:|
| Right element | 48/48 | 46/48 | 46/48 | 44/48 (45 corrected) |
| Right element and value, nothing else touched first | 47/48 | 46/48 | 45/48 | 43/48 (44 corrected) |
| Billed tokens | 8,601,665 | 7,964,722 | 11,825,180 | 9,220,723 |
| Uncached input | 738 | 720 | 770 | 862 |
| Cache writes | 986,693 | 713,380 | 1,098,524 | 665,330 |
| Cache reads | 7,580,698 | 7,212,231 | 10,665,443 | 8,499,900 |
| Output | 33,536 | 38,391 | 60,443 | 54,631 |
| Cost | $5.04 | $3.96 | $6.07 | $4.06 |
| Median tokens per goal | 137,950 | 112,257 | 215,148 | 151,968 |
| Median cost per goal | $0.100 | $0.065 | $0.118 | $0.062 |
| Model requests | 312 | 296 | 385 | 376 |
| Context added by the end, median | 13,924 | 5,219 | 15,863 | 3,902 |
| Median turns | 5 | 5 | 7 | 7 |
| Sessions that hit the 12 turn cap | 3 | 4 | 7 | 4 |
| Median wall time | 9.9 s | 9.5 s | 13.5 s | 12.3 s |

Each arm divided by xarvis-mcp, with a 95% bootstrap interval over goals. Above 1 means xarvis-mcp used less.

| | Billed tokens | Cost | Input tokens up to the right step |
|---|---:|---:|---:|
| Playwright as installed | 0.93 (0.83 to 1.03) | 1.24 (1.06 to 1.46) | 0.86 (0.77 to 0.94) |
| Playwright with the hint | 0.86 (0.76 to 0.98) | 0.98 (0.86 to 1.11) | 0.70 (0.60 to 0.82) |
| agent-browser | 1.28 (1.14 to 1.43) | 1.49 (1.27 to 1.73) | 1.22 (1.07 to 1.39) |

No goal reached 3x on tokens against Playwright as installed. One did on cost.

## Does the agent use `browser_find` by itself?

Rarely. With nothing said about it, 7 of 48 sessions called it, 11 calls in all. 46 sessions called `browser_snapshot`, 60 calls, and 50 of those were full page snapshots.

One extra sentence in the prompt changes that. 47 of 48 sessions used `browser_find` (85 calls), only 4 full snapshots were left, and the cost fell to $3.96. That's level with xarvis-mcp.

## Why xarvis-mcp doesn't win

It does add less to the context, 3,902 tokens against 13,924 by the end of a goal. But Claude Code sends about 19,800 tokens of its own with every request, and that's 72% of Playwright's bill and 81% of xarvis-mcp's. The number of requests decides the total, and xarvis-mcp needed 376 against 312.

41 of those requests were wasted on one bug. Sonnet sends `value: null`, xarvis-mcp answers "value must be a string", and the agent sends it again. It happened in 40 of 48 sessions and cost about 1.0M tokens. 36 of the 41 were clicks, which don't use a value at all. 0.1.1 accepts those, which would bring the token ratio to roughly 1.03 by my estimate. The other 5 were checkbox steps, where the value says tick or untick, so they're still refused. We haven't run the 48 goals again on 0.1.1.

The default snapshot of 800 tokens is also often too small. The agent asked for more in 69 of 129 snapshots.

3x was out of reach here. It allows 59,734 tokens a goal, which is three requests with nothing from the page in them. Loading the tools, opening the page, reading it, clicking and answering already takes five.

## Misses

- xarvis-mcp, `job-3`: it has no file upload.
- xarvis-mcp, `saas-6`: the whole table row is the link. The agent opened the row's menu instead and ran out of turns.
- xarvis-mcp, `store-5`: the agent kept taking snapshots to find a boot's price and ran out of turns.
- xarvis-mcp, `settings-1`: my mistake. xarvis-mcp asked for approval of the exact step in the goal, and the script that stands in for the person said no. I fixed the script and ran that one session again, and it passed for 165,029 tokens (164,922 before).
- Playwright with the hint and agent-browser, `job-6`: both filled Position 3 for "second previous employer". The goal can be read that way.
- Playwright with the hint and agent-browser, `store-5`: out of turns.

xarvis-mcp needed a yes from a person on 5 goals. Without one it would refuse those steps. The other arms never ask.

## Limits

- One run per goal and arm, with one model in one agent. An agent that sends less of its own context would give page size more weight.
- The pages are ours and mostly don't react to clicks, so agents in every arm kept checking after the right step. The last column of the ratio table leaves that part out.
- The cap was 12 turns. We planned 6, but normal sessions take 5 to 8.
- Claude Code refused at least one agent-browser command in 40 of 48 sessions (48 refusals in all) because nobody was there to allow it. That adds about one request a session to that arm.
- Six sessions ran at a time on one Mac, so wall times are only good for comparing the arms.

## Files

The rules are in [`real-agent/PROTOCOL.md`](real-agent/PROTOCOL.md), written before the full run, with the correction dated at the end. Every session's tokens, cost and tool calls are in [`receipts/2026-12-21-real-agent-48goals.json`](receipts/2026-12-21-real-agent-48goals.json). The full records stay local in `eval/out/real_agent_48goals/`.

```
node eval/real-agent/run.mjs --agent-browser <path to the agent-browser binary>
node eval/real-agent/report.mjs
```
