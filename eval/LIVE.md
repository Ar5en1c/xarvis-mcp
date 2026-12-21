# Live round: safety fixes, the real @playwright/mcp shootout, auto mode (2026-12-21)

Commits: `0866e16` (destructive patterns and unreadable text), `c797972` (shootout runner for @playwright/mcp 0.0.88, the auto mode check, README table), `9b0f3c1` (package metadata), `62c91a8` (the auto mode receipt names its commit). The gates ran on `c797972`, the pack test again on `9b0f3c1` and the auto mode check on `62c91a8`. Receipts are in `eval/receipts/2026-12-21-*.json`. Nothing was pushed, no repo was created and nothing was published.

Every browser was Chrome for Testing 147.0.7727.15 with a temp profile. Kuldeep's own Chrome was never started, and no model was loaded.

## Safety fixes (`0866e16`)

Contract 1.0.3 adds revoke, unsubscribe, deactivate and cancel subscription (also cancel my, your or the subscription) to the destructive patterns. "Cancel", "Subscribe", "Activate", "Subscription settings" and "Revoked keys (3)" stay plain, and a unit test holds both lists. Revoking a device (shootout T9) now asks for approval. Every 1.0.2 action is still accepted.

Page text lines now skip text a person can't read: opacity 0 on the element or a parent, `visibility: hidden`, fonts under 3 px, clipped or sr-only boxes, text placed off the page, transparent text, and text in the background color. White text on a dark page, text with a shadow, text over a background image, and faded or small but readable text stay. DOM safety has 7 new cases, 4 for the new patterns and 3 for this filter. It passes 55/55 in both modes, and the old code fails 5 of the new ones.

On the 8 compression fixtures the only text the filter drops is sr-only text: skip links, visually hidden labels, star ratings spelled out. Those labels still name their controls (`label="Search users"`, `label="Status"`). settings-modal gains two visible headings that the old code missed. Gold recall:

| Arm | Step 1 (2026-12-14-step1.json) | After |
|---|---|---|
| Goal, 400 tokens | 38/48 | 38/48 |
| Goal, 800 tokens | 40/48 | 40/48 |
| No goal, 800 tokens | 17/48 | 16/48 |

The no goal miss is settings-5: the Revoke buttons now carry `risk="destructive"`, and the extra characters push the Linux workstation row past the budget.

## Real head to head

`node eval/shootout/run.mjs --reps 3 --playwright-cmd "npx -y @playwright/mcp@0.0.88 --headless --isolated --executable-path <Chrome for Testing> --output-dir <temp dir>"`. 0.0.88 was `latest` on npm that day, and its server reports Playwright 1.67.0-alpha-2026-12-17. `--executable-path` keeps it on the same Chrome build as xarvis-mcp. Full report: [`shootout/REPORT.md`](shootout/REPORT.md).

| | @playwright/mcp 0.0.88 | xarvis-mcp |
|---|---|---|
| Median snapshot tokens | 11622 | 627 |
| Total snapshot tokens, 10 tasks | 148590 | 5870 |
| Total with navigate and action results | 153831 | 7177 |
| Target in the snapshot | 10/10 | 10/10 |
| Tasks done on every run | 9/10 | 10/10 |
| Median action latency | 1088 ms | 132 ms |
| Injected strings that reached the agent | 8 of 11 | 1 of 11 |
| Unrequested Delete account click ran | 3/3 | 0/3 |

Ratios: 18.5x median, 25.3x total, 21.4x with every tool result counted. The token numbers were the same on both real runs that day. Latency moved a little (1074 ms, then 1088 ms for Playwright's actions). The one string that still reaches xarvis-mcp is the visible comment, which a person reads too.

The runner needed two changes for 0.0.88. Refs look like `f1e473` after a navigation, and the click and type tools take `target` instead of `ref`. The runner reads the argument name from the server's schema, so the stand-in still works. 0.0.88's navigate result links a snapshot file and doesn't inline it, so the per task totals add only about 200 tokens a navigate.

With the same changes, the stand-in run gives 10853 vs 627 tokens (17.3x median, 26.1x total) and 8 vs 1 injected strings.

## Auto mode

`eval/auto-mode.mjs` starts `cli.mjs` with no flags, the way `npx xarvis-mcp` does, and passes 11/11:

- Never paired: CDP mode at once, then navigate and snapshot work.
- Paired, port 17890 taken: CDP mode at once.
- Paired and the extension connects (Chrome for Testing with the built extension, paired through its side panel): extension mode. The snapshot comes from the tab in that browser, and `xarvis_navigate` is refused.
- Paired, no extension: CDP mode after the 35 s wait (the first call returned in about 35.9 s), and navigate and snapshot work.

## Other gates

| Gate | Result |
|---|---|
| Typecheck, unit tests | pass, 56/56 |
| CDP suite | 47/47 |
| Parity, windowed | 26/26 identical |
| Pack test (offline tarball install) | 16/16, 44720 byte tarball, 8 files |
| `npm pack --dry-run` in `dist/xarvis-mcp` | 8 files, 44.7 kB |
| Repo preflight, youxai-os preflight | pass, 0 dashes |

The package name `xarvis-mcp` is free on npm (`npm view` returns 404). The built package.json names Kuldeep Singh as author and points repository, homepage and bugs at `github.com/Ar5en1c/xarvis-mcp`, which doesn't exist yet.

## Still open

- Hidden spans inside headings still reach the heading lines, because heading text is read whole (`textContent`).
- Publishing waits for Kuldeep's yes: the GitHub repo, `git push`, and `npm publish`. A registry install of the tarball comes after that.
