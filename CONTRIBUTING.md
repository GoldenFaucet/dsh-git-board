# Contributing / 参与贡献

Thanks for improving dsh-git-board. Before filing an issue or pull request, check whether the problem belongs to this repository rather than to DeepSeek Harness itself, `dsh-better-sidebar` or `dsh-purge`.

## Development setup

- Node.js `>= 24.9.0` (the suite uses Node's built-in test runner).
- Optional: DeepSeek Harness to verify behaviour in the real UI.
- The browser half is a single plain file, `src/client.js`, with no build step. The host half is ESM under `src/index.js` and `src/host/`.

```sh
git clone <your-fork-url>
cd dsh-git-board
npm test
```

`npm test` needs no `npm install` and makes no network requests. Keep it green on Linux, macOS and Windows; platform-specific tests must skip explicitly with a reason.

## Engineering conventions

See [AGENTS.md](AGENTS.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). The most important rules:

- Host code imports only `node:` built-ins or relative modules. Git always goes through `runGit(cwd, argvArray)`; never build a shell string.
- Register every method that mutates a repository or working tree in `WRITE_METHODS` in `src/host/core.js`. Keep read-only methods out of that set.
- Keep the client a single file that only requires host baseline modules. Add new user-facing strings to every language dictionary with a consistent key set; fall back to English where needed.
- Use existing `--dsw-alias-*` theme tokens and the `--dsw-radius-*` scale. Full-round pills pair `border-radius: 999px` with `corner-shape: round`. In-panel overlays use `position: absolute`.
- Do not change the fixed heights used by list virtualization (`ITEM_HEIGHTS`: group 21px, folder 16px, row 24px; history rows 26px) without updating measurement code and tests.
- Preserve path checks, content verification and undo records on destructive writes. Do not add telemetry, remote reporting or credential storage.
- Keep `package.json` and `dsh.plugin.json` versions aligned and record user-visible changes at the top of `CHANGELOG.md`.

## Pull requests

1. Branch from the latest `main` with a focused topic.
2. Keep the diff scoped; update Chinese and English docs when user-facing behavior changes.
3. Add tests for new behavior. Style/contract checks live in `tests/smoke.mjs`; host behavior belongs in the matching `tests/*.test.mjs`.
4. Run `npm test` and state in the PR what you verified, on which platform and DSH version, and what remains unverified.
5. Never commit tokens, absolute local paths, private repository screenshots, `node_modules` or build caches.

## Optional UI probes

`scripts/*-probe.mjs` drive an **already running, isolated** DSH web instance that has the required plugins and throwaway fixtures installed. They do not start or restart DSH.

- Provide a DeepSeek Harness source checkout that contains Playwright via `DSH_CHECKOUT=/path/to/deepseek-harness` (some scripts also accept `BOARD_PROBE_PLAYWRIGHT`).
- Pass the isolated instance URL with its local access token and an output directory as documented at the top of each script. Some probes use `BOARD_PROBE_OVERVIEW=1` or similar flags to create temporary repositories.
- Use `scripts/demo-repo.mjs` for a fully fictional demo repository when taking manual screenshots.
- Never point write/destructive probes at a real working tree.

These probes are maintainer diagnostics, not required CI gates. When fixing a UI regression, prefer adding an offline contract check in `tests/smoke.mjs`.

## Reporting

- Bugs and ideas: open a GitHub Issue with reproduction steps, expected/actual behavior, DSH version, OS and theme. Redact private content from screenshots and logs.
- Security: do not open a public issue; follow [SECURITY.md](SECURITY.md).
