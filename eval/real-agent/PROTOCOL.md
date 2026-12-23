# Real agent, 48 goals: protocol

Written after a wiring check (2 goals) and a smoke run (8 goals, one per page) and before the full run, which starts from nothing and covers all 48 goals again. The numbers go in `eval/REAL_AGENT_48GOALS.md`.

The question: does a real agent pay at least 3x less with xarvis-mcp than with @playwright/mcp as people install it, at equal task success?

## Setup

- Agent: Claude Code (`claude -p`), model `claude-sonnet-5-6` at its default effort, one fresh session per goal and arm. Default built in tools, default permission mode, no user settings, no personal CLAUDE.md, auto memory off.
- Goals: the 48 of `eval/compress/goals.json` on their 8 pages, served from 127.0.0.1. 8 goals need a value the agent can't know (an email address, a city, a file), and the prompt gives it in the same words in every arm.
- Browser: the same Chrome for Testing for all arms, headless, with every host but 127.0.0.1 unresolvable.
- Arms:
  1. `playwright`: @playwright/mcp 0.0.88 with nothing said about its tools.
  2. `playwright-find`: the same, plus one sentence that prefers `browser_find` over full snapshots.
  3. `agent-browser`: 0.45.1 through Bash, with the two lines its README says to add to CLAUDE.md.
  4. `xarvis`: xarvis-mcp 0.1.0 from `dist/xarvis-mcp` (same code as npm, compared byte for byte).
- Caps: 12 turns and 180 s a session. A 6 turn cap was the first idea, but normal sessions already take 5 to 8 turns, so it would cut sessions off and hide their cost.
- One run per goal and arm. Arms run side by side and rotate, so none always starts on a colder prompt cache.
- xarvis-mcp asks a person before submit and revoke steps. Nobody sits at `claude -p`, so a relay on the pipe answers: yes only if the prompt shows the step the goal asks for. The report counts how many goals needed it.

## Grading

The page reports every control that gets a click, input or change. No model grades anything.

- `gold`: the exact gold element was acted on. For goals with a value, it got input.
- `done`: gold, with the right value, and no other control touched before it (closing the cookie banner is fine).

Most of these pages don't react to a click. In the smoke run agents often did the right step and then kept looking for a sign that it worked, in every arm. The prompt stays as it is, so that cost is in the totals, and the report also gives the tokens up to the right step.

## Gate

Both sums run over all 48 goals, failed sessions included.

- Tokens: everything billed (input, cache writes, cache reads, output) in arm 1 divided by the same in arm 4.
- Cost: `total_cost_usd` in arm 1 divided by arm 4.
- Equal success: xarvis-mcp's `gold` count is no more than 2 goals below arm 1's.

Pass means both ratios are 3.0 or more at equal success, and then the token headline comes back. Anything less and it doesn't.

Also reported, and not part of the gate: input tokens up to the right step, the same ratios against arms 2 and 3, a 95% bootstrap interval over goals, and the tokens on top of what Claude Code sends anyway.

## Correction after the run (Dec 21, 2026)

The relay had no entry for `settings-1` ("Click Confirm to apply the change."), so it said no to the step the goal asks for, which breaks the rule above. The full run keeps that miss. The entry is fixed, that one xarvis session was run once more into `eval/out/real_agent_48goals_rerun/`, and the report gives both counts. The other two refusals were right: the agent wanted to press Confirm after `settings-4` was already done, and to tick an extra checkbox in `settings-6`.

## Rerun on 0.2.0 (written Dec 23, 2026, before the run)

Only the xarvis arm runs again, over all 48 goals, once each, with the same rules, model, caps, Chrome for Testing and grading. The records go in `eval/out/real_agent_48goals_v020/`. The other arms keep their December 21 numbers. The gate is the same.

- 0.2.0 was changed after reading the misses of this very set. It lists clickable rows (`saas-6`), keeps prices next to their product (`store-5`) and can upload a file (`job-3`). So the new count shows that these misses are fixed. It says less about pages we haven't seen.
- The relay gets an entry for `job-3`: yes if the prompt names an upload of `resume.pdf`. The fixed `settings-1` entry stays.
- Those three goals run once first as a wiring check, in their own folder, and again in the full run.
- A first full run was stopped partway, before I looked at any totals. While it ran I found that hidden text inside a link in a heading still reached the agent through the link's label. I fixed that and started all 48 again on the fixed build. The records of the stopped run stay in `eval/out/real_agent_48goals_v020_stopped/` and count for nothing.
