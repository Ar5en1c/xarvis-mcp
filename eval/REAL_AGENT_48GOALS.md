# Real agent, 48 goals: xarvis-mcp against @playwright/mcp

Neither version passes the gate, so there's no token savings claim for xarvis-mcp.

| Gate, fixed before the first run | Needed | 0.1.0, Dec 21 | 0.2.0, Dec 23 |
|---|---:|---:|---:|
| Billed tokens, Playwright as installed / xarvis | 3.0 | 0.93 | 1.05 |
| Cost in USD, Playwright as installed / xarvis | 3.0 | 1.24 | 1.31 |
| Right element, xarvis against Playwright's 48 | at most 2 fewer | 44 | 48 |

0.2.0 gets as many goals right as Playwright, for about the same tokens and 23% less money. Playwright told to use `browser_find` costs about the same as 0.2.0 ($3.96 against $3.86).

0.1.0 billed 7% more tokens than Playwright, cost 19% less, and finished fewer goals. One of its 4 misses was a mistake in the test setup. Corrected, it's 45 against 48, and both ratios stay the same.

## The 0.2.0 rerun

Only the xarvis arm ran again: all 48 goals, once each, with the same model, caps, pages, browser and grading.

| xarvis-mcp | 0.1.0, Dec 21 | 0.2.0, Dec 23 |
|---|---:|---:|
| Right element | 44/48 (45 corrected) | 48/48 |
| Right element and value, nothing else touched first | 43/48 (44 corrected) | 46/48 |
| Billed tokens | 9,220,723 | 8,174,942 |
| Uncached input | 862 | 778 |
| Cache writes | 665,330 | 657,590 |
| Cache reads | 8,499,900 | 7,468,151 |
| Output | 54,631 | 48,423 |
| Cost | $4.06 | $3.86 |
| Median tokens per goal | 151,968 | 147,043 |
| Median cost per goal | $0.062 | $0.067 |
| Model requests | 376 | 335 |
| Context added by the end, median | 3,902 | 5,707 |
| Median turns | 7 | 6.5 |
| Sessions that hit the 12 turn cap | 4 | 1 |

Each arm of December 21 divided by 0.2.0, with a 95% bootstrap interval over goals:

| | Billed tokens | Cost | Input tokens up to the right step |
|---|---:|---:|---:|
| Playwright as installed | 1.05 (0.93 to 1.15) | 1.31 (1.13 to 1.53) | 1.18 (1.07 to 1.29) |
| Playwright with the hint | 0.97 (0.86 to 1.08) | 1.03 (0.92 to 1.14) | 0.96 (0.83 to 1.16) |
| agent-browser | 1.45 (1.28 to 1.59) | 1.57 (1.34 to 1.81) | 1.67 (1.55 to 1.80) |

What changed for the goals 0.1.0 missed:

- `saas-6`: the table row that opens the record was never in the snapshot, because it also holds a checkbox and a menu button. No agent could have clicked it. 0.2.0 lists such rows.
- `store-5`: a price shares no word with "cheapest waterproof hiking boot", so the snapshot dropped it. At 800 tokens it had 0 prices, and at 4,000 it had 1. 0.2.0 ranks a price with its product and has 9 at 800 tokens.
- `job-3`: 0.2.0 can upload a file, and a person approves each one.
- `settings-1`: the test script's fixed answer.

Read the 48 with care:

- I changed 0.2.0 after reading the misses of these same 48 goals. The rerun shows those misses are fixed. It isn't a fresh test.
- `job-6` can go either way. "Second previous employer" is ambiguous, and the agent picked the right field in this run and the wrong one in the stopped run below.
- A first try at this run was stopped after 24 sessions (23 right, `job-6` wrong), because I found that hidden text in a link inside a heading still got through. I fixed that and started all 48 again.
- The other arms weren't run again. Theirs used Claude Code 2.1.354 and this one 2.1.357. The Mac was also much busier this time, so I don't compare wall times.
- 5 goals needed a yes from a person: `job-2`, `job-3`, `news-3`, `settings-5` and `settings-6`.

# The run of December 21, with 0.1.0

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

41 of those requests were wasted on one bug. Sonnet sends `value: null`, xarvis-mcp answers "value must be a string", and the agent sends it again. It happened in 40 of 48 sessions and cost about 1.0M tokens. 36 of the 41 were clicks, which don't use a value at all. 0.1.1 accepts those, which I estimated would bring the token ratio to roughly 1.03. The other 5 were checkbox steps, where the value says tick or untick, so they're still refused. We never ran 0.1.1 on the 48 goals.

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

The rules are in [`real-agent/PROTOCOL.md`](real-agent/PROTOCOL.md), written before the full run, with the correction dated at the end. Every session's tokens, cost and tool calls are in [`receipts/2026-12-21-real-agent-48goals.json`](receipts/2026-12-21-real-agent-48goals.json) and, for 0.2.0, [`receipts/2026-12-23-real-agent-48goals-v020.json`](receipts/2026-12-23-real-agent-48goals-v020.json). The full records stay local in `eval/out/real_agent_48goals/` and `eval/out/real_agent_48goals_v020/`.

```
node eval/real-agent/run.mjs --agent-browser <path to the agent-browser binary>
node eval/real-agent/report.mjs
node eval/real-agent/run.mjs --arms xarvis --out eval/out/real_agent_48goals_v020
node eval/real-agent/report.mjs --xarvis eval/out/real_agent_48goals_v020
```
