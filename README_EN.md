# dsh-git-board

[简体中文](README.md) | English

> A visual Git workspace for DeepSeek Harness: branches, commit history, working-tree changes and conflict resolution in one focused interface.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/node-%3E%3D24.9-339933)
![DSH](https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.1-4d6bfe)

dsh-git-board is a Git panel that runs inside DeepSeek Harness. On wide surfaces it is a three-pane workspace — branch tree, commit history, changes and commit composer. On a narrow sidebar it switches to a vertical layout, and the all-repositories overview shows every checkout at a glance.

> **One identifier everywhere**: the project, package, visible title, HTTP route, browser storage keys and rollback checkpoint directory all use `dsh-git-board`. Starting with 0.4.0, legacy namespaces are no longer read; a fresh install or upgrade initializes settings under the new identifiers.

## Features

### Repository workspace

- **Three panes, responsive chrome**: branch tree, history and changes on wide screens; stacked panes in a narrow sidebar. Dividers are draggable and reset on double-click.
- **Branch tree**: local, remote and tag groups with favourites, checkout, create, rename, merge, rebase, delete, compare and context menus.
- **Commit graph**: coloured lanes and merge edges; date, author, subject and local/remote/tag refs. Search text or hash, then narrow by scope, branch, user, date or path. Sort newest-first or oldest-first.
- **Commit details and diffs**: inspect changed files and line-by-line diffs inline or in the right sidebar.
- **Changes**: stage, unstage, stage/unstage all, discard, group by directory, multi-select and bulk actions, rubber-band selection and path copy.
- **Commit composer**: commit, amend, commit and push, and optional AI-written commit messages through the model already configured in DSH.
- **Branches and remotes**: fetch, push, pull, tags, stash and worktrees. Pull offers merge (`--no-rebase`), rebase (`--rebase`) or fast-forward only (`--ff-only`).

### Three-way conflict resolver

When a merge, rebase or pull stops on conflicts, open a file from the Conflicts group:

1. **By hunk** shows Base, Ours and Theirs side by side.
2. Choose ours, theirs or keep both (either order) for each region, or switch to **Manual edit** for the complete result.
3. Saving writes the file and runs `git add`. Continue or abort the original Git operation from the operation bar once all conflicts are resolved.
4. Binary, oversized and modify/delete conflicts are resolved by taking a whole side.

During a rebase Git stores the new base in index stage 2 (ours) and the replayed commit in stage 3 (theirs); the labels follow those index stages.

### All-repositories overview

- Switch between the current repository and **All repositories** from the panel header.
- Each checkout is a card with its repository name, branch, change count, file list and quick commit controls. Cards are responsive and bounded to roughly 440–500px, so a lone or trailing card never stretches across the row.
- Clean repositories appear as compact cards of the same width and remain one click from opening.
- Staging and committing inside a card targets that card's checkout without changing the session's bound repository.

### Composer status pill

- Shows the current repository, branch, ahead/behind counts and number of changed files in the conversation composer, without an opaque background and without hiding the permission level.
- Follows the composer's measured row width: wide at ≥ 840px, medium at ≥ 700px, narrow otherwise. Medium keeps the repository name; narrow keeps only its icon.

### Per-turn file rollback

- Optional integration with `dsh-purge`: Rewind restores files changed during that turn before rewinding the conversation and placing the original prompt back in the composer.
- Content-addressed baselines are recorded on `turn/start`, `tools/pre-execute` and `turn/end`. Restore refuses to overwrite a file edited after the turn and lists the conflicting paths.
- Checkpoints live under `DSH_HOME/plugin-data/dsh-git-board/rollback`, keeping the latest 24 manifests per session. `.git`, `node_modules`, cache/build outputs, virtual environments, temporary/backup directories and single files above 8 MiB are excluded. See [Rollback notes](docs/ROLLBACK.md).

## Requirements

- DeepSeek Harness with `engines.dsh >= 0.2.2-rc.1`.
- Optional: [`dsh-better-sidebar`](https://www.npmjs.com/package/dsh-better-sidebar) `>= 0.12.0` for the bottom workbench and floating dock. Without it, the plugin uses DSH's native right sidebar and conversation view tab.
- Node.js `>= 24.9.0` to run the test suite from source.

## Install

Clone or download this repository. In DSH open **Plugins → Add plugin** and select the repository root, or install that local directory with your DSH plugin manager. Refresh the session afterwards:

- the conversation view tabs show **dsh-git-board**;
- the native right sidebar's new-tab menu lists **dsh-git-board**;
- with `dsh-better-sidebar` installed, its right-sidebar and bottom-workbench `+` menus expose the same panel.

> The repository root is the installable plugin package; there is no build step. Host changes under `src/host/` need a DSH restart. The client under `src/client.js` is loaded directly by DSH's module loader.

## Development

```sh
npm test
```

The suite uses Node's built-in test runner and needs no dependencies or browser. `tests/smoke.mjs` holds file-level contracts and style constraints; the remaining suites cover HTTP APIs, graph rendering, repository scanning, date formatting, conflict resolution and rollback. Integration tests create temporary local bare remotes and never touch the network or a real project.

Architecture and maintenance notes live in [AGENTS.md](AGENTS.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). `scripts/` contains optional interaction probes that need a running DSH instance and Playwright; read [CONTRIBUTING.md](CONTRIBUTING.md) first.

## Safety and data

- Git is always invoked with argument arrays, never concatenated shell commands.
- HTTP routes are served by the local DSH web server behind its loopback / same-origin trust fence.
- Conflict writes accept only repository-relative paths that `git status` still reports as unmerged; manual saving is limited to UTF-8 text up to 1 MiB.
- The plugin stores no account credentials, tokens or SSH keys. Push and pull use the machine's existing Git configuration.
- Rollback checkpoints stay on the local machine. AI commit messages call the model already configured in DSH only when the user clicks the button, and use the user's quota.

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## License and acknowledgements

Released under the MIT License; see [LICENSE](LICENSE).

The Git panel foundation comes from [KannaKuron/dsh-ide-git](https://github.com/KannaKuron/dsh-ide-git) 0.42.0 (MIT). Upstream copyright belongs to its author and contributors. dsh-git-board adds the repository overview and interface refresh, three-way conflict editor, selectable pull strategies, composer status pill and per-turn file rollback.

Some icon geometry in the composer and panel comes from [Lucide Icons](https://github.com/lucide-icons/lucide) under ISC; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before starting; report security issues privately as described in [SECURITY.md](SECURITY.md).
