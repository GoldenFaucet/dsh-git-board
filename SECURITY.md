# Security Policy / 安全策略

## Supported versions

Security fixes target `main` and the latest published release. Upgrade before reporting an issue against an older build.

## Reporting a vulnerability

Use this GitHub repository's **Security → Report a vulnerability** (private vulnerability reporting). Do not disclose unrepaired vulnerabilities, real repository content, access tokens or exploitation details in a public issue, discussion or screenshot.

Please include:

- affected dsh-git-board version, DeepSeek Harness version and operating system;
- whether the issue concerns the host HTTP routes, Git argument handling, conflict writes, rollback snapshots or the browser UI;
- minimal reproduction steps and expected/actual behavior;
- for file or command issues, use only harmless local temporary repositories, never real credentials or third-party data.

Maintainers will acknowledge the report, assess impact and coordinate disclosure after a fix is available. Allow reasonable time for remediation before publishing details.

## Plugin boundary

- The plugin runs no remote service. Its routes are registered on DSH's local web server behind the loopback / same-origin trust fence.
- Git commands are executed directly as argv arrays, never through a shell.
- Conflict writes are restricted to repository-relative paths that remain unmerged in `git status`; manual text saves are limited to UTF-8 files of at most 1 MiB.
- Rollback checkpoints stay under `DSH_HOME/plugin-data/dsh-git-board/rollback`. Restore verifies current content and refuses to overwrite files edited after the turn.
- No telemetry is collected. The plugin does not store cloud tokens, Git credentials or SSH private keys. AI commit messages call the model configured in DSH only when clicked; review that model provider's data policy separately.
- If you suspect a vulnerability in DeepSeek Harness, `dsh-better-sidebar` or `dsh-purge`, report it to the corresponding project's maintainers.
