# Undo to a point

Every user message has an **Undo to this point** action in its action row. Rewinding to a message restores workspace files to the state before that message, removes that message and every later turn from the conversation, and puts the original message text back into the composer. The feature ships with `dsh-git-board` alone.

## Non-Git workspaces

- When the workspace scan finishes and finds no Git repository, the panel switches from the repository picker/overview to a lean **Session History** (`会话记录`) view. Git-only chrome (repository switcher, changes tab, commit box, branch/history/stash/action bar) is hidden; the checkpoint toolbar and list stay complete: scope switch (current session / all in this directory, locked to the directory when no session is active), engine label, storage usage, clear with confirmation, per-checkpoint expansion, inline diff preview, single-file and whole-turn restore, copy patch, rewind and delete. The stage-turn button is omitted because there is no Git index.
- The thin header carries a rescan button. Running `git init` (or otherwise making a checkout discoverable) and rescanning returns the panel to the full Git chrome automatically. Without a repository root, checkpoint calls use the workspace `cwd` (`scope.cwd`), so both `scope: 'session'` and `scope: 'repo'` work in ordinary non-Git directories.
- In the native right sidebar the tab title follows the mode: **Session History** with a clock glyph while the workspace is non-Git, and back to the original Git tab title and commit glyph once a checkout is discovered.

## What is recorded

- `turn/start` stores the workspace baseline before the turn runs. `tools/pre-execute` waits for the baseline so tools cannot write before the snapshot exists. The turn-opening `user/message` is linked to the turn by message id, text and event seq. `turn/end` stores the final workspace state.
- Checkpoints, manifests and `rewinds.json` live under `DSH_HOME/plugin-data/dsh-git-board/rollback`, never inside the managed repository.
- When `git` is available, turns are captured by the Shadow Git engine: one bare repository per workspace under `DSH_HOME/plugin-data/dsh-git-board/rollback/shadow-git/<workspace-hash>.git`, driven with explicit `--git-dir` and `--work-tree`. Plain non-Git directories get Git-native snapshots, per-turn diffs and file restore without ever creating a `.git` directory inside the workspace. Existing Git repositories use the same shadow store with zero intrusion: their own `.git`, index, refs and hooks are not written.
- When `git` is unavailable the engine degrades to content-addressed `file-blobs`; checkpoints written by the old `file-blobs` engine remain readable and restorable. Each checkpoint records its `engine`, `workspaceRoot`, `changedCount` and `sizeBytes`, and status responses expose `storage: { engine, root, totalCount, totalBytes }`.
- The latest 24 active checkpoints per session are kept and checkpoints older than 30 days expire. Both defaults are configurable through `rollbackConfigSet` and persisted in `config.json` under the rollback data directory (`DSH_HOME/plugin-data/dsh-git-board/rollback/config.json`); `rollbackConfigGet` reads the effective values. Rewound manifests are removed immediately once `rewinds.json` is written. Automatic garbage collection (on startup and throttled after pruning) removes expired checkpoints (preserving `rewinds.json`) and reclaims unreferenced objects/blobs past their grace window. Content addressing avoids duplicating identical files.
- Scope: regular files and symlinks under the session working directory. Omitted: `.git`, `.hg`, `.svn`, `node_modules`, `.tmp`, `.venv`, caches, `dist` / `build` / `target`, `backup-*` directories, and files larger than 8 MiB.

## Managing checkpoints

- `rollbackStatus({ sessionId })` lists checkpoints for one session. `rollbackStatus({ cwd, scope: 'repo' })` aggregates every session that ran under the same workspace, and reports `scope` plus `storage.totalCount` / `storage.totalBytes`.
- `rollbackRestoreFiles` restores one file (`paths: ['a.txt']`) or the whole turn (omit `paths`) from a checkpoint's baseline, without truncating the conversation or writing `rewinds.json`; the checkpoint itself stays available.
- `rollbackDelete` removes a single checkpoint. `rollbackClear` removes checkpoints for a session, a repository (`cwd` + `scope: 'repo'`) or everything (`scope: 'all'`); passing `expiredOnly: true` only removes checkpoints past the retention window.
- `rollbackConfigSet` updates `maxCheckpoints` or `retentionDays` (defaults 24 / 30). Out-of-range or non-positive values are rejected with HTTP 400.

## Rewind rules

1. A rewind targets a user message id (or a turn index). Files are verified and restored turn by turn from the latest completed turn back through the target turn.
2. Before touching the workspace, the current content of every changed path is compared with the recorded end-of-turn state for its turn. If the user or another turn changed a file afterwards, the rewind refuses to overwrite it and reports the conflicting paths.
3. Conversation truncation uses the DSH session log: an empty `user/message` surface replacement marker with id prefix `board-rewind-` replaces the target message and every later model-visible surface node. The marker is durable, so a reload cannot restore the removed messages. The host wraps `session.deriveMessages()` to keep the empty marker out of model history and flushes the session when available.
4. Persisted rewind ranges hide the target and later rendered turns on the conversation page, including after a page reload. The client also fills the composer draft with the target message's original text.
5. Truncation is atomic with the file restore: if appending the surface marker fails, the restored workspace files are put back and the request fails without changing conversation state.

## Host APIs

| Method | Kind | Purpose |
| --- | --- | --- |
| `rollbackStatus` | read | Report available checkpoints (including `sessionId`, `workspaceRoot`, `engine`, `changedCount`, `sizeBytes`), message ids/texts, persisted hidden turn ranges, `scope`, and `storage`. Accepts `sessionId`, or `cwd` + `scope: 'repo'` to aggregate across sessions. |
| `rollbackTurnFiles` | read | List files added, modified or deleted by one turn. |
| `rollbackTurnDiff` | read | Return the per-turn diff patch for one path. |
| `rollbackToPoint` | write | Restore files through the target message/turn, truncate the conversation at that message, and return the message text and hidden turns. |
| `rollbackRestore` | write | Compatibility alias for `rollbackToPoint` (defaults to the latest completed turn). |
| `rollbackRestoreFiles` | write | Restore only files (single path in `paths` or the whole turn) from a checkpoint; never truncates the conversation or writes `rewinds.json`. |
| `rollbackDelete` | write | Delete one checkpoint and return `{ deleted, checkpointId, storage }`. |
| `rollbackClear` | write | Remove checkpoints by `sessionId` or by `cwd` with `scope: 'session' \| 'repo' \| 'all'`; `expiredOnly: true` limits removal to expired checkpoints. Returns `{ removedCount, storage }`. |
| `rollbackConfigGet` | read | Read the retention policy `{ maxCheckpoints, retentionDays, storage }`. |
| `rollbackConfigSet` | write | Update `maxCheckpoints` and/or `retentionDays`; invalid values are rejected with HTTP 400. Returns `{ maxCheckpoints, retentionDays, storage }`. |

All methods use the routed POST transport and trust fence. `rollbackToPoint`, `rollbackRestore`, `rollbackRestoreFiles`, `rollbackDelete`, `rollbackClear` and `rollbackConfigSet` are writes: they are listed in `WRITE_METHODS` and enter the write queue. `rollbackStatus`, `rollbackTurnFiles`, `rollbackTurnDiff` and `rollbackConfigGet` are read-only and stay outside `WRITE_METHODS`.
