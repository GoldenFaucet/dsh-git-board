# dsh-git-board

[简体中文](README.md) | English

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/node-%3E%3D24.9-339933)
![DSH](https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.1-4d6bfe)

A Git panel plugin for DeepSeek Harness (DSH), built on top of [KannaKuron/dsh-ide-git](https://github.com/KannaKuron/dsh-ide-git). No build step required; manage branches, commit history, working-tree changes, and merge conflicts directly in a session tab or sidebar.

![Three-column repository workbench](docs/screenshots/workbench.png)

## Features

- Repository workbench: three-column layout (branch tree, commit graph, changes & commit) on wide screens, switching automatically to a stacked layout in narrow sidebars.
- Changes & commits: stage, unstage, discard, directory grouping, multi-select batch actions, amend, commit & push, and optional AI commit message generation using the active DSH model.
- Branches & remotes: checkout, create, rename, merge, rebase, delete, compare, stash, tags, worktree management as a native main-pane tab, and pull with selectable strategy (merge / rebase / ff-only).
- Three-way conflict editor: side-by-side base / ours / theirs view with per-hunk resolution, manual editing, and continue/abort controls.
- All-repositories overview: inspect all Git repositories in the workspace as cards, each supporting independent staging and commits.
- Composer status capsule: shows the active repository, branch, ahead/behind counts, and dirty file count in the chat composer bar.
- Undo to a point: every user message has an **Undo to this point** action that verifies and restores workspace files across that message and later turns, removes that message and everything after it, and puts the original text back into the composer. See [docs/ROLLBACK.md](docs/ROLLBACK.md).

<details>
<summary>More screenshots (Three-way conflict editor / All-repositories overview)</summary>

![Three-way conflict editor](docs/screenshots/conflict.png)

![All-repositories overview](docs/screenshots/overview.png)

</details>

## Install

Requirements: DeepSeek Harness `>=0.2.2-rc.1` and `git` available on the host.

Option 1: install from npm

```sh
npm install dsh-git-board
```

Option 2: install from source

Clone this repository and add the repository root in DSH via **Plugins -> Add Plugin**. The root directory is ready to load without building.

Refresh the page after installation. The panel appears as `Git 面板` in the session view tabs, the native right sidebar menu, and `dsh-better-sidebar` menus if installed.

### Upgrade notes

Starting with 0.4.0, legacy namespaces are no longer supported. The package name, routes, storage keys, and rollback directory all use `dsh-git-board`, and settings will re-initialize on first upgrade.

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
