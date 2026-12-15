# dsh-git-board v0.2.0 release notes

**The Git panel learns to yield — and to stay out of the way all day.**

Released 2026-12-15 ｜ Covers v0.1.1 → v0.2.0 ｜ [简体中文](RELEASE_NOTES_v0.2.0.md) ｜ [Full changelog](CHANGELOG.md)

## Before we begin

v0.1.1 put the entry points, settings, and conflict resolution out in the open. v0.2.0 adds no new giant button on the surface. Across six commits, almost everything changes in places you only notice after using the panel for a while: **position, inheritance, and boundaries**.

- The Git status capsule in the composer no longer guesses from the total row width. It measures how much room its neighbors actually need, then decides how much of itself to show.
- When AI writes commit messages or resolves a whole file, it no longer picks a separate model behind your back. An explicit setting still wins; otherwise it follows the session's active model and reasoning effort.
- The panel is treated as a plugin that stays open all day: caches have ceilings, locks share one identity, rollback leftovers get collected, and stalled model streams time out on their own.

This is not a routine "fix a few bugs and polish the experience" release. It answers three real questions: **Is the composer squeezing other buttons? Is AI using the model I'm actually using? After a full day, is it still light on its feet?**

## 1. The status capsule: measure the neighbors first

### Why the old behavior felt off

The old logic looked only at the total width of the composer row and sorted it into three tiers with fixed thresholds. But the room left for Git on two rows of the same width differs completely when the model picker expands, the permission button grows, or an attachment appears. The Git capsule could end up squeezing someone else, or truncating itself even though there was plenty of space.

### How it is measured now

`measureComposerAvailableWidth(rowNode, rootNode)` walks from the composer row down to the plugin's root node. At every level it subtracts padding, borders, and flex gaps, then subtracts the natural outer width of every visible sibling except the Git capsule itself (`getBoundingClientRect` versus `scrollWidth`, whichever is larger, plus margins). Elements out of layout — `display:none`, `visibility:hidden`, and absolute or fixed positioned elements — are ignored. The final budget leaves an 8px safety margin.

Because the Git capsule is excluded from its own measurement, the budget is one-way: it cannot oscillate through "I shrink → more room appears → I grow again." Neighboring controls are also protected with `flex-shrink: 0`. The permission, model, and send buttons are no longer squashed by the Git capsule. When room runs short, Git is the one that yields.

The capsule's own width and the maximum widths for the repository and branch names come from CSS variables computed at runtime: `--board-cs-max-w`, `--board-cs-repo-max`, and `--board-cs-branch-max`. Measurements are refreshed when the repository, branch, change count, or ahead/behind state changes, and `ResizeObserver` plus `MutationObserver` keep track of changes in the row and its siblings.

### A four-tier budget

`composerBudgetOf(availableWidth, metrics)` turns the remaining space into one of four tiers based on the actual state:

| Tier | Repository name | Branch name | Change count | When it sits well |
| --- | --- | --- | --- | --- |
| `wide` | Shown, grows with space (up to 160px; up to 200px for a single repo without a branch) | Shown, up to 130px | Number with unit | Plenty of room; full context at a glance |
| `medium` | Shown (up to 120px) | Shown (up to 104px, narrowing under pressure) | Compact number | Moderate width; keeps repository identity |
| `narrow` | Hidden | Shown (up to 96px, narrowing down to 32px) | Compact number | Tight bar: branch icon and name only |
| `compact` | Hidden | Hidden | Icons only | Very tight: one trigger opens the picker |

These limits are not another set of rigid thresholds. They are budgets computed live from the remaining room. The space left over for text is shared between repository and branch names: first each gets enough to be readable, then both can grow in proportion.

### Combining at the tightest width: one icon, two tabs

When the budget reaches `compact` and a branch is checked out, the old repository button becomes a single trigger. Clicking it opens a menu with two tabs, **Branch** and **Repository**. It starts on the branch tab and lazily loads the local branch list, which you can search, switch, or create from. The repository tab reuses repository search and keeps the manual open-other-repository entry. Below a 52px budget, the change count disappears as well and the last bit of space goes to the icon.

### The marquee finally stops

Long names used to be measured only when the text or initial state changed. Labels are now watched by `ResizeObserver`. Once the container is wide enough to fit the whole name, the scrolling animation stops immediately. In the running two-chunk structure, `scrollWidth` covers both chunks, so overflow is judged by comparing half the scroll width minus the 28px seam against `clientWidth`. A running label is no longer mistaken for one that always overflows, and idle animation frames are no longer kept when the label fits or is paused.

## 2. AI follows the active session instead of opening its own account

### Three rules

1. **A model is explicitly chosen in plugin settings** → use it. That is clear user intent.
2. **No model is chosen** → read the model of the current `sessionId` from DSH's model directories, join it as `provider/model`, and inherit the session's current reasoning effort.
3. **The plugin explicitly sets a reasoning effort** → the plugin setting overrides the session's effort.

This is implemented by `effectiveAiRouteOf(sessionId, settings)`. It reads the session model snapshot through the host-provided `modelDirectories.directoryFor(sessionId)`, accepting both `dir.getSnapshot()` and `dir.store.getSnapshot()`. If the snapshot lacks a provider or model, or contains unexpected slashes, it quietly falls back to the previous host path rather than throwing an error in the middle of a click.

### Where it is active

- **AI commit messages**: `model` and `reasoningEffort` in the request now travel through the resolved route.
- **Whole-file AI resolve**: it also uses the inherited model and effort. The suggestion is still placed in the manual edit area for preview only.
- Per-hunk **AI suggest** keeps its previous argument path for now. It is not part of this inheritance, and these notes will not claim otherwise.

### A stalled stream can no longer hold the commit button hostage

On the host, `collectCommitStream` used to do nothing but wait for the next `for await` chunk. A half-open upstream connection could leave `commitBusy` true forever, after which every click on "AI commit message" came back with "already being written". The model stream now has two gates:

- **45-second idle timeout**: if the next chunk does not arrive within 45 seconds, the stream is considered stalled.
- **150-second total wall-clock cap**: whatever trickle of output arrives in between, the call ends at 150 seconds.

When a timeout fires, an `AbortController` asks the runtime to cancel the stream. The collector does its best to call and await `iterator.return()` in `finally` (for at most 200ms, without duplicating waits on errors), then throws an HTTP 504 `llm-timeout`. The error propagates out of `commitMessage` / `callSessionLlm`, so the `finally` around `commitBusy` always resets it. A ghost request cannot block your next click forever.

## 3. Rebalancing for "open all day": memory, observers, and caches

Ten minutes of demo feels light. A full day of use feels heavy. v0.2.0 puts a bound on every unbounded growth point we could find:

| State | Before | Now |
| --- | --- | --- |
| `paintRoot` map | Only ever grew | LRU, capped at 64 |
| Persisted repository preferences and manual repositories (localStorage) | Accumulated one entry per session | At most 100 session keys per map; inserting an existing key refreshes its order |
| `commitEffortsCache` | One entry per model, never removed | LRU, capped at 64; hits are deleted and re-inserted |
| `gitMeCache` | One entry per repository, never removed | LRU, capped at 64 |
| Rollback `hashCache` | One entry per file, never removed | LRU capped at 20,000; for 5 minutes a verified entry is trusted without another disk `blobExists`; entries are evicted when GC removes their blob |
| `repoScanCache` | Read with a 15-second TTL only | Capped at 32; expired entries are cleared; reads and writes refresh LRU order; scans still stop at 60 rows |
| `undoStacks` | Expired entries only cleared when that repository was read | Capped at 16 repositories; each access prunes expired entries across all repositories and maintains LRU order; each stack keeps its 20 entries and 30-minute TTL |
| `rollbackHidden.turns` / `ranges` | Accumulated per session | LRU capped at 64 each; hidden ranges are now interval sets |

### Late responses no longer overwrite fresh state

Loading `summary` / `stats`, `branches`, and commit history `log` now carries a per-request generation (`summarySeqRef`, `branchesSeqRef`, `commitsSeqRef`). If the generation is stale when a response arrives, the result is dropped: no `setState`, no merging a late statistics payload, and no overwriting a repository or branch you have already switched to. Rapid repository switches, repeated refresh clicks, and slow stats behind a fast list no longer flash stale data onto the screen.

### Less pointless DOM work

- **Global tooltip**: every `pointermove` used to call `document.elementFromPoint` directly. Now the handler first checks whether the event target is inside one of this plugin's roots (`target.closest(TIP_ROOTS)`). If not, it hides and returns. If so, it records the coordinates and coalesces the hit test into at most one `requestAnimationFrame` callback. Dragging and touch behavior are unchanged. If a frame is still pending on unmount, it is cancelled.
- **Hidden rewound turns**: the `MutationObserver` used to watch every child change under the whole `document.body`. It now prefers the `[data-chat-flow]` conversation-flow container and falls back to `body` only when that container is missing. If the observed node disconnects, it re-attaches. When there are no hidden rules and no stale hidden markers in the DOM, the callback returns without scheduling a frame; `applyRewoundVisibility` exits early on its own when there is nothing to do. On unmount the observer is disconnected and the target is cleared.

## 4. Rollback and concurrency: making "recoverable" a promise you can keep relying on

### Lifecycle of checkpoints and blobs

Rollback stores workspace snapshots for every user turn. Left uncleaned forever, they become an invisible disk sink. v0.2.0 makes the lifecycle explicit and documents it in [docs/ROLLBACK.md](docs/ROLLBACK.md):

- Each session keeps only its newest **24 active checkpoints**.
- After a successful rewind, the rewind record is appended to `rewinds.json` first (hidden turns and the restored composer draft rely on it), and only then are the corresponding rewound manifests removed. `rewinds.json` is never removed by GC.
- `collectRollbackGarbage` runs once about 1.5 seconds after host startup (its timer is `unref`'d so it never keeps the process alive), and again after old checkpoints are pruned. GC is throttled to **5 minutes** and single-flight, so duplicate scans cannot race ongoing work.
- Checkpoints older than **30 days** and manifests that fail to parse are removed.
- A content-addressed blob is deleted only when no active turn or retained manifest references it and it is past its **10-minute grace window**. Referenced hashes are collected from active turns both before and after the disk scan, so turns that start during GC do not lose their material. Deleted blobs are also evicted from the hash cache.
- When a new checkpoint pushes past the cap, already rewound or restored manifests are cleared first; remaining active checkpoints are kept newest-first up to 24.

There is a deliberate trade-off here: **checkpoints are a short-term safety net for rewinding, not a permanent archive.** If you need file history from before a given turn, rely on your Git history.

### Concurrency details filled in

- **One identity for a repository's write lock**: `lockKeyOf` resolves the path with `path.resolve` and lowercases it on Windows, so `C:\Repo`, `c:\repo`, and a relative path can no longer take separate locks and write the same repository at once. Rollback wraps the whole file-mutation phase in `withRepoLock`, mutually exclusive with the panel's Git writes.
- **Consistent workspace roots for rollback**: comparisons use `sameWorkspaceRoot` (resolved paths, case-insensitive on Windows), in step with how lock keys are decided.
- **Tools never race the baseline**: not only does the main session wait for its own baseline. Subagents and other active turns sharing the root workspace also await the baseline snapshot for the matching workspace when `tools/pre-execute` fires. A failed baseline records no checkpoint and does not block the tool.
- **The active-turn table stops leaking**: after `turn/end` settles, `finally` removes `activeTurns[sessionId]` only if the entry still belongs to that turn.
- **Resumed or lazy-loaded sessions filter rollback markers too**: `session/event` calls `wrapSessionDeriveMessages(session)` on the first event it sees. Even when a resumed session never fired `session/created`, old empty `board-rewind-` markers cannot leak into model history.
- **Rollback tidies up after itself**: when restoring removes a file, empty parent directories are now pruned with `rmdir` step by step, never above the workspace root and stopping at the first non-empty directory. On Windows, restored symlink targets are created as `junction` for directories and `file` for files. If permissions cause `EPERM`, the host returns 409 `rollback-symlink-eperm` with an explicit Chinese message explaining that Developer Mode or administrator rights are required, instead of handing back a raw low-level error.

## 5. Tightened boundaries: each one maps to a concrete scene

| Scene | What happens now |
| --- | --- |
| Another web page in the browser sends a cross-site request to the local panel | Loopback is no longer trusted unconditionally. When `Origin` or `Referer` is present it must be same-origin; when `Sec-Fetch-Site` is present only `same-origin`, `same-site`, and `none` are accepted. Anything else gets 403. Local non-browser clients without those headers still work. |
| A browser sends a simple `text/plain` POST with `fetch` | Requests with `Sec-Fetch-*` or `Origin` that declare a `Content-Type` must use `application/json` (parameters allowed), or they receive 415 `unsupported-media-type`. |
| A relative path such as `..\outside.txt` on Windows | `requireRelativePath` now splits on both `/` and `\` when checking for `..` segments, and also rejects NUL, drive prefixes, and a leading `/`. |
| Diagnostic logs record a remote URL with a username or token | Git argument logs replace the credential part of `scheme://user:pass@` with `***@`. |
| Git times out or produces an abnormal amount of output | The entire child process tree is terminated (on Windows with `taskkill /PID <pid> /T /F`; on other platforms with `SIGKILL`), awaiting both the killer and the child before rejecting. stdout keeps only the first 8 MiB and is marked `truncated: true`. When a process is stopped for hitting the output cap, its effective exit code is treated as 0 rather than falsely reported as a failure. |
| A model stream never ends | A 45-second idle timeout or 150-second total cap aborts the stream, returns 504 `llm-timeout`, and releases the commit lock. |
| Very many repositories or submodules | Submodule top-level detection, branch reads, and origin reads are each capped at 8 concurrent operations. `repoScanCache` holds at most 32 entries. |

## 6. Small things that make everyday use smoother

- **Deleting a remote tag has a contextual entry**: when remotes are configured, a tag row's context menu offers **Delete Remote Tag...**. The shared `PromptDialog` now accepts `options` and renders them as a `datalist`, so typing autocompletes existing local tag names; opening it from a tag row prefills that tag. Deletion still goes through the confirmed remote-delete flow and pushes the removal to the remote.
- **English host errors become readable Chinese**: while the UI is Chinese (`t('title') === 'Git 面板'`), common host errors are mapped to specific, actionable Chinese banners: only lock files or binary changes so no commit message can be written, no model configured, a rejected non-fast-forward push, failed remote authentication, an unresolvable remote host, and more. The original text stays in the hover tooltip so you can copy it for logs or a search.
- **Git panel settings are reachable from the Settings page**: alongside the `plugins.bundle.config` card on the plugin detail page, the client now registers a `settings.section` entry in the DSH settings sidebar (`id: 'git-board'`, `order: 34`, label from the current language's title for the panel). Both entries render the same `RailSettingsCard`; one provides placement, the other the plugin-page presentation, and both unregister callbacks run on teardown. The matching smoke test moved from 6 to 7 keyed-slot seats.
- **A 180×180 icon asset**: the repository gains `assets/icon-180.png` for plugin-market or listing scenarios. The current `package.json` `files` list does not include `assets/`; a distribution channel that needs it should add it to its packaging config.

## 7. v0.1.1 → v0.2.0 at a glance

| Commit | Focus | What changes for you |
| --- | --- | --- |
| `c377ad1` | Remote tag menu, localized host errors, 180px icon | Delete a remote tag from the tag row with autocomplete; common English errors get a Chinese companion, with the original in the tooltip |
| `baa0daa` | Narrower DSH compatibility range; remove the standalone left-rail entry and third-language dictionaries | No standalone Git icon in the left rail; only full Chinese and English dictionaries, other languages fall back to English; the client shrinks by about ten thousand lines |
| `bedf516` | Status capsule shrinks by remaining space; AI inherits the session model | Composer controls stop squeezing each other; commit messages and whole-file AI resolve use the session model and reasoning effort by default |
| `26909b5` | Combine repository and branch pickers at the tightest width | One icon opens two tabs; the change count hides at the extreme; the marquee stops once the label fits |
| `2858bbe` | GC, memory ceilings, concurrency locks, security boundaries | Rollback disk and memory stay bounded over time; late responses no longer overwrite fresh state; loopback CSRF and non-JSON requests are blocked; locking, paths, and process cleanup are stricter |
| `a408565` | Register a Git panel settings entry in the settings sidebar | Open Git panel settings directly from Settings, sharing the same card as the plugin detail page |

## 8. Compatibility, upgrading, and rollback notes

- **How to upgrade**: update the plugin through DSH's plugin manager and restart the host so the new compatibility range is read again. If you mount it as a development plugin, restart the DSH host. Frontend changes take effect after a page refresh.
- **Entry points**: the standalone Git panel entry in the left navigation rail is gone, and so is the `sidebarEntry` setting. Use the session view tab, the native right sidebar, `dsh-better-sidebar`, or the Git panel entry on the Settings page.
- **Languages**: the UI follows the complete Simplified Chinese and English dictionaries. Chinese variants such as Traditional Chinese, Hong Kong, and Macau use the Simplified Chinese dictionary; other languages display English.
- **DSH range**: `>=0.2.2-rc.1 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`. The Node requirement remains `>=24.9.0`. 0.4.0 and later are outside the declared range.
- **Rollback data**: checkpoint records for rewound turns are removed immediately and stop occupying a session's 24-checkpoint allowance; content blobs that are no longer referenced are reclaimed by later GC. Checkpoints older than 30 days are also reclaimed automatically, while `rewinds.json` is always preserved. This is deliberate storage governance, not rollback failing; hidden records for already-rewound sessions are unaffected.
- **Interface behavior**: cross-site browser requests to loopback and browser POSTs with a non-JSON `Content-Type` are rejected. The plugin's own client is unaffected. AI streams end with 504 `llm-timeout` after 45 seconds without a new chunk or 150 seconds in total.

## 9. Verification and honest notes

- Automated tests: the full suite ran on the new code with 220 of 221 tests passing, one skipped for the platform (the POSIX shell fixture on Windows), and zero failures. New regression coverage includes rollback GC and empty-directory pruning, `deriveMessages` wrapping for resumed sessions, loopback cross-site requests, the 415 response for non-JSON `Content-Type`, and Windows backslash path traversal.
- Structural regressions: smoke tests were updated for the capsule's available-space measurement, the four-tier budget, the combined picker, the assertion that neighboring controls never shrink, and the settings card seat count (7 keyed-slot seats).
- No width-by-width manual visual regression was run in a real DSH host for the new Settings-page entry, the four capsule tiers, or the compact combined menu. Those behaviors are covered by source-level structural tests and host interface tests. After upgrading, glance at a wide workbench, a narrow right sidebar, and an extremely tight composer to confirm they sit well with your actual theme and DSH version.

## Closing

v0.1.1 hung up the sign. v0.2.0 starts caring whether the sign blocks a crowded hallway, whether finding AI means introducing yourself all over again, and whether the building gets slower after a month of running nonstop. Next time you open the Git panel, it should sit quietly where the composer has room, write your commit message with the model your session is already using, and clean up after itself when you close it.
