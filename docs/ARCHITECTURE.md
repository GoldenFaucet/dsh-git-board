# Architecture

dsh-git-board is a DeepSeek Harness bundle with two halves. It ships as plain ESM and plain browser JavaScript; there is no bundler, transpiler or generated output.

```text
DSH web client ──► src/client.js ──POST /dsh-git-board/api/<method>──► src/host/
   slots, panel,        single module, no build step                         http.js trust fence
   composer pill                                                             core.js queue + routing
                                                                              git.js argv runner
                                                                              read / write / undo
                                                                              repos + commit-message
                                                                              conflict + rollback
```

## Package entry points

| Path | Role |
| --- | --- |
| `package.json` | Bundle manifest. `dsh.bundle.patch` points to `cordis.patch.yml`; `dsh.client` declares browser injection. |
| `cordis.patch.yml` | Inserts the host plugin row. Only the host half loads from here. |
| `dsh.plugin.json` | DSH plugin metadata; version stays in sync with `package.json`. |
| `src/index.js` | Host entry. Exports `Config` and `apply(ctx)`, registers the HTTP prefix, optional LLM services and rollback hooks. |
| `src/client.js` | Entire browser half, wrapped in `window.__ModuleLoader__.load`. Registers the workbench and optional seats through dependency injection. |
| `locale/`, `icon.svg` | Display metadata for the plugin catalog. Runtime strings live in the language dictionaries inside `src/client.js`. |
| `scripts/`, `tests/` | Maintainer probes and automated tests. Neither is shipped in the npm tarball. |

The npm package, plugin id, host route, browser storage prefix, CSS namespace and rollback directory all use `dsh-git-board`; the visible runtime title in the sidebar and top bar is the Chinese display name `Git 面板`. Internal DOM/style identifiers use the `board-` prefix and probe environment variables use `BOARD_`. Version 0.1.0 intentionally starts fresh under these identifiers; no legacy namespace is read.

## Host half

- **Transport** (`src/host/http.js`): JSON POST methods below `/dsh-git-board/api`, with request size limits and a loopback / same-origin trust fence. No shell commands are accepted from the client.
- **Queue and routing** (`src/host/core.js`): read methods run independently; mutating methods are listed in `WRITE_METHODS` and serialized per repository.
- **Git execution** (`src/host/git.js`): every command is `runGit(cwd, argv)` with a bounded timeout and no shell interpolation.
- **Read/write features** (`read.js`, `write.js`, `undo.js`, `repos.js`): summaries, logs, branches, diffs, staging, commits, remote operations, undo records and workspace scanning. Undoable working-tree overwrites return an undo id. Filesystem work in the mutating, undo, conflict, repository-scan and rollback modules uses `node:fs/promises` so it never blocks the host event loop.
- **Commit messages** (`commit-message.js`): uses the host's optional `llm` and `sessions` services. When they are absent the rest of the plugin still works.
- **Conflicts** (`conflict.js`): local `git merge-file --diff3` produces base/ours/theirs regions. Writes are limited to unmerged paths; manual text saving is UTF-8 and at most 1 MiB.
- **Rollback** (`rollback.js`): per-turn checkpoints, multi-turn restore to a user message, session surface truncation and persisted hidden turn ranges. See [ROLLBACK.md](ROLLBACK.md).

## Client half

`src/client.js` is deliberately a single file with no build step. It only requires baseline modules already provided by DSH (`react`, Cordis and optional UI primitive helpers). User-facing text is looked up through the live locale translator; adding a string requires updating every dictionary in the file so key sets stay aligned.

### Surfaces

The panel measures its own container rather than asking which host window it is in:

| Chrome | When | Layout |
| --- | --- | --- |
| `columns` | Wide enough for a workbench (`width >= 880` and wider than tall, or immersive conversation seat) | Vertical action rail; branch tree │ main pane (history + split diff, or worktrees via the main strip) │ changes and composer |
| `stack` | Narrow/tall native sidebar | Horizontal action strip; tree over changes over one tabbed window for history, diff and worktrees |
| `compact` | Very narrow (`< 400px`) | Horizontal action strip; tabbed window with compact labels, worktree tab and tree toggle |

Default column sizes are 200px tree and 290px changes; both side columns may shrink (140px/200px floors) so the middle pane always keeps at least a 360px floor. Stacked panes use lighter defaults — tree 20%, changes 50% in `stack`; 22% and 50% in `compact` — leaving the majority of a narrow sidebar to history while giving the file list room to breathe. Dragged sizes are stored per bucket. A one-time layout revision drops only stored stacked sizes from older releases; column widths and the tree fold preference remain.

Worktrees are a first-class main-pane tab in every chrome, never a panel overlay. The stacked chromes add the worktree tab to the same `board-split-tabs` strip that already switches history and diff; `columns` shows its familiar history + diff split while history is active and swaps only the middle pane to the worktree list when that tab is chosen. History, diff and worktrees stay mounted as hidden tab panes when inactive (the same `board-tab-pane-hidden` mechanism as `stack`/`compact`), preserving list filters, scroll offsets, the active file in a multi-file diff and worktree scroll position. The branch tree, changes list, commit box and outer pane gutters remain mounted and operable throughout; the history/diff split and its inner gutter stay mounted inside the inactive hidden pane. Tab switches keep a loaded diff, opening an inline diff leaves the worktree tab (external previews leave the panel's tab untouched), and binding a worktree repository resets the main pane to history.

### Overview

`Panel` in `all` mode renders `AllRepos` → `RepoCard` per dirty checkout plus compact cards for clean ones. Every card reads only status rows for its own path and sends writes with its own `{ cwd, repoRoot }`. Cards share a wrapping flex row: basis 440px, growth capped at 500px, so three fit in the 1480px page and trailing cards never stretch. Requests are concurrency-limited.

### History and changes

- History rows are windowed at a fixed 28px height; change-list rows are virtualized with fixed heights from `ITEM_HEIGHTS` (group 22px, folder 22px, row 24px). Every fixed row pins `box-sizing: border-box` and its CSS height so style changes cannot drift from the JS constants.
- History search/sort/filter live in one toolbar. Scope, branch, user, date and path open in an in-flow drawer; active narrowing count is shown on the funnel badge.
- Changes and branch selections are mutually exclusive, so bulk actions always target one list.

### Design system

All surfaces use existing `--dsw-alias-*` theme tokens so light, dark and transparent themes keep working. Full-round pills pair `border-radius: 999px` with `corner-shape: round`; other corners consume the `--dsw-radius-*` scale. Menus and dialogs stay absolute inside the panel instead of `position: fixed`. Each selector in the client stylesheet has one authoritative rule; the former layout-refresh overrides are merged into their original definitions instead of being appended as a second layer.

The browser half stays a single, build-free file loaded directly by `window.__ModuleLoader__`. Runtime locale dictionaries (`ZH`, `EN` and the third-language blocks) remain inline in `src/client.js` because the host loader does not load a separate i18n module; all dictionaries must stay key-compatible. Background polling timers pause while `document.hidden` is true and guard against overlapping in-flight requests.

## Bundle compatibility

- `dsh-better-sidebar` is an optional peer. When present, the workbench registers as a floating/dockable tab; when it is absent or unloaded, native sidebar and conversation-view slots remain available.
- Undo-to-point registers a user-message action through the official `conversation.chat.user-actions` slot and hides rewound turns from the conversation flow after reload.
- Composer status uses the nearest flex row containing the right-side actions (or marked `data-dct-row` by a compact toolbar plugin); it does not assume the row still has `flex-wrap: wrap`.

## Test strategy

| Suite | Coverage |
| --- | --- |
| `tests/smoke.mjs` | Manifest/bookkeeping, locale key parity, host import and argv posture, sheet contracts, pane geometry, parser/format helpers and UI static invariants. |
| `tests/api.test.mjs` | Host methods through the HTTP handler against temporary repositories. |
| `tests/graph.test.mjs`, `tests/repos.test.mjs` | Graph layout and repository discovery/naming. |
| `tests/date-format.test.mjs` | Relative/absolute commit date formatting. |
| `tests/conflict.test.mjs` | Merge/rebase conflict flows, whole-side and binary conflicts, path safety. |
| `tests/rollback.test.mjs` | Multi-turn precise restore, overwrite protection, session truncation failure rollback and hidden-message persistence. |

The optional `scripts/*-probe.mjs` files drive a running, isolated DSH web instance for layout, dock, conversation-tab and selection checks. They are maintainer diagnostics, not part of CI.
