# Undo to a point

Every user message has an **Undo to this point** action in its action row. Rewinding to a message restores workspace files to the state before that message, removes that message and every later turn from the conversation, and puts the original message text back into the composer. The feature ships with `dsh-git-board` alone.

## What is recorded

- `turn/start` stores the workspace baseline before the turn runs. `tools/pre-execute` waits for the baseline so tools cannot write before the snapshot exists. The turn-opening `user/message` is linked to the turn by message id, text and event seq. `turn/end` stores the final workspace state.
- Checkpoints live under `DSH_HOME/plugin-data/dsh-git-board/rollback`, never inside the managed repository. Rewind ranges are stored beside them in `rewinds.json`.
- The latest 24 active checkpoints per session are kept; rewound manifests are removed immediately once `rewinds.json` is written. Automatic garbage collection (on startup and throttled after pruning) removes checkpoints older than 30 days (preserving `rewinds.json`) and reclaims unreferenced blobs past their grace window. Content-addressed blobs avoid duplicating identical files.
- Scope: regular files and symlinks under the session working directory. Omitted: `.git`, `.hg`, `.svn`, `node_modules`, `.tmp`, `.venv`, caches, `dist` / `build` / `target`, `backup-*` directories, and files larger than 8 MiB.

## Rewind rules

1. A rewind targets a user message id (or a turn index). Files are verified and restored turn by turn from the latest completed turn back through the target turn.
2. Before touching the workspace, the current content of every changed path is compared with the recorded end-of-turn state for its turn. If the user or another turn changed a file afterwards, the rewind refuses to overwrite it and reports the conflicting paths.
3. Conversation truncation uses the DSH session log: an empty `user/message` surface replacement marker with id prefix `board-rewind-` replaces the target message and every later model-visible surface node. The marker is durable, so a reload cannot restore the removed messages. The host wraps `session.deriveMessages()` to keep the empty marker out of model history and flushes the session when available.
4. Persisted rewind ranges hide the target and later rendered turns on the conversation page, including after a page reload. The client also fills the composer draft with the target message's original text.
5. Truncation is atomic with the file restore: if appending the surface marker fails, the restored workspace files are put back and the request fails without changing conversation state.

## Host APIs

| Method | Purpose |
| --- | --- |
| `rollbackStatus` | Report available checkpoints, message ids/texts, and persisted hidden turn ranges. |
| `rollbackToPoint` | Restore files through the target message/turn, truncate the conversation at that message, and return the message text and hidden turns. |
| `rollbackRestore` | Compatibility alias for `rollbackToPoint` (defaults to the latest completed turn). |

All methods use the routed POST transport and trust fence. `rollbackToPoint` and `rollbackRestore` are writes and enter the per-repository write queue.
