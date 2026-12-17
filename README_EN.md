![dsh-git-board](assets/hero-banner.png)

# dsh-git-board

[简体中文](README.md) | English

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/node-%3E%3D24.9-339933)
![DSH](https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.1-4d6bfe)

A Git panel plugin for DeepSeek Harness (DSH), evolved from [KannaKuron/dsh-ide-git](https://github.com/KannaKuron/dsh-ide-git) (0.42.0). Single-file and zero-build: install and manage branches, commit history, working-tree changes, merge conflicts, multi-repo workspaces, and turn-level file rollbacks directly inside a session tab or sidebar.

![Three-column repository workbench](docs/screenshots/workbench.png)

## Highlights

Building on upstream `dsh-ide-git`, `dsh-git-board` introduces and reworks the following capabilities for conversational coding, narrow sidebars, and multi-repository workflows:

### Undo to any point in a conversation

Every user message carries a standalone **Undo to this point** button with no external chat plugin required. It verifies and restores workspace files in reverse turn order (covering edits, deletions, additions, and binary files while checking for later manual edits), truncates that message and all subsequent turns (persisted across reloads), and puts the original prompt back into the composer for editing. If session truncation fails, file restoration is automatically rolled back. See [docs/ROLLBACK.md](docs/ROLLBACK.md).

### Inline three-way conflict editor with dual AI assistance

When a `merge`, `rebase`, `cherry-pick`, or `revert` hits conflicts, clicking **Resolve conflicts** or double-clicking a conflicted file jumps directly into an inline three-way conflict editor inside the main pane instead of a blocking full-screen modal. The changes list remains visible underneath (automatically tucked to 28% height with a draggable divider) so you can inspect remaining conflicts and switch files seamlessly.

- Side-by-side `ours / theirs` code panes with semantic tinting and collapsible `base` (automatically stacking on narrow viewports);
- In-editor **AI suggest** (per-hunk with 20 lines of surrounding context) and **AI resolve** (whole-file), reusing the active DSH model route and plugin model/reasoning settings, stripping markdown code fences, rejecting leftover conflict markers, and always previewing before writing to disk;
- One-click **Send to chat** to populate the DSH composer with the conflicted file path, operation, and conflict count so the active session agent can resolve complex cross-file conflicts with full context;
- Built-in continue and abort controls for active Git operations.

### All-repositories overview

Inspect every Git repository in the workspace on one screen. Dirty repositories appear as individual cards supporting inline file inspection, staging, AI commit messages, commits, and diffs; clean repositories stay compact in the same responsive wrapping grid (440px base, 500px max, preventing lone trailing cards from stretching full width).

### Composer Git status capsule

Displays the active repository, branch, ahead/behind counts, and dirty file/line details directly in the chat composer bar. It fits the space left after neighboring controls instead of squeezing the permission, model, or send buttons, and offers quick repository and branch switching. At the tightest widths it folds into one icon that opens a tabbed **Branch / Repository** picker. See the [0.2.0 release notes](RELEASE_NOTES_v0.2.0_EN.md).

### Enhanced AI commits and staging clarity

- Persistent **ZH / EN** language toggles in both the main commit box and overview cards (synced globally across mounted panes); selecting both produces a parallel bilingual commit message (Simplified Chinese followed by its English translation);
- Draft notes as AI guidance: any text already typed in the commit box is included as guidance when clicking **Write with AI**, while keeping one-click undo back to your original notes;
- Instant staging clarity: staged (green tint + left accent), unstaged/untracked (warm amber tint), and conflicted (red tint + left accent) rows and group headers stand apart at a glance;
- Right-aligned Amend, Stage All, Commit, and Commit & Push bar with IME-safe `Ctrl/Cmd + Enter` submission.

### Sidebar-first layout and unified interaction

- Unified icon-rail navigation in narrow sidebars: two consolidated, draggable split views — **Workbench (History & Changes)** (30/70) and **Branches & Worktrees** (70/30); wide three-column mode (>= 880px) also shares the left sidebar between branches and worktrees;
- Consistent selection model across changes, history, branches, tags, commit details, and worktrees: single-click selects, `Shift` range-selects, `Ctrl/Cmd` toggles, `Ctrl+A` selects all, `Ctrl+C` copies paths, and double-click opens inline diffs or commit details with no floating overlay drawers;
- Every divider supports smooth pointer dragging with text-selection lock and double-click reset; the history toolbar packs advanced filters into an on-demand funnel drawer with an active-count badge; host I/O is fully async and background polling pauses when the tab is hidden.

<details>
<summary>More screenshots (Three-way conflict editor / All-repositories overview)</summary>

![Three-way conflict editor](docs/screenshots/conflict.png)

![All-repositories overview](docs/screenshots/overview.png)

</details>

## Core Features (Inherited from Upstream)

Retains the foundational Git workbench implemented by [KannaKuron/dsh-ide-git](https://github.com/KannaKuron/dsh-ide-git):

- Wide three-column workbench (branch tree, commit graph, changes & commit) and inline diff viewer (split/unified modes, line wrap, and send-lines-to-chat).
- Staging, unstaging, discarding, directory grouping, batch actions, amend, commit & push, and pull with selectable strategies (`merge`, `rebase`, `ff-only`).
- Standard branch, remote, stash, tag, and worktree management with a reversible undo stack.

## Install

Requirements: DeepSeek Harness `>=0.2.2-rc.1` and `git` available on the host.

Install from source or a GitHub Release archive (the repository root is ready to load without building):

```sh
git clone https://github.com/GoldenFaucet/dsh-git-board.git
```

You can also download and extract a source archive from [Releases](https://github.com/GoldenFaucet/dsh-git-board/releases). Then add the repository root in DSH via **Plugins -> Add Plugin**.

Refresh the page after installation. The panel appears as `Git 面板` in the session view tabs, the native right sidebar menu, and `dsh-better-sidebar` menus if installed.

### Upgrade notes

Starting with 0.1.0, legacy namespaces are no longer supported. The package name, routes, storage keys, and rollback directory all use `dsh-git-board`, and settings will re-initialize on first upgrade.

## Deployment

- Operating systems: works on Windows, macOS, and Linux using the host `git` binary.
- Local and remote hosts: HTTP routes mount under the DSH web server and inherit its same-origin / LAN trust boundary; remote deployments work through the browser with no extra ports required.
- Runtime reload: changes under `src/host/` require restarting DSH; `src/client.js` takes effect on page reload.
- Optional companions: [`dsh-better-sidebar`](https://www.npmjs.com/package/dsh-better-sidebar) `>=0.12.0` enables bottom dock and floating panes. It is optional.

## Security & Data

- All Git commands run via argument arrays without shell string interpolation.
- No credentials, tokens, or SSH keys are stored; remote operations reuse the host Git configuration.
- Rollback snapshots stay local under `DSH_HOME/plugin-data/dsh-git-board/rollback`. See [SECURITY.md](SECURITY.md) for reporting vulnerabilities.

## Development & Testing

Running tests from source requires Node.js `>=24.9.0` with no extra dependencies:

```sh
npm test
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for architecture notes and [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines.

## License & Attribution

Released under the MIT License. See [LICENSE](LICENSE).

Thanks to [KannaKuron/dsh-ide-git](https://github.com/KannaKuron/dsh-ide-git) (0.42.0, MIT) for providing the solid architectural and functional foundation, and to [`dsh-better-sidebar`](https://www.npmjs.com/package/dsh-better-sidebar) for the unified UI design language. Selected icon geometry is from [Lucide Icons](https://github.com/lucide-icons/lucide) (ISC). Full notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Contributors: GoldenFaucet, Gemini, DeepSeek.

> Maintained on a personal best-effort basis; responses to issues and PRs may be slow. Feel free to fork and customize.
