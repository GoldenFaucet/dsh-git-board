# Per-turn file rollback

Per-turn file checkpoints ship with the plugin. They let "rewind this turn" undo the workspace files changed by that turn as well as the conversation. The conversation rewind button is provided by the optional `dsh-purge` plugin; without it, the host APIs still expose checkpoint status and restore.

## What is recorded

- `turn/start` stores the workspace baseline before the turn. `tools/pre-execute` waits for that baseline so a tool cannot write before the snapshot exists. `turn/end` stores the final state.
- Checkpoints are stored under `DSH_HOME/plugin-data/dsh-git-board/rollback`, never inside the managed repository.
- The latest 24 checkpoints per session are kept. Objects are content-addressed, so identical content is not duplicated.
- Scope: regular files and symlinks under the session working directory. Omitted: `.git`, `.hg`, `.svn`, `node_modules`, `.tmp`, `.venv`, caches, `dist` / `build` / `target`, `backup-*` directories, and single files larger than 8 MiB. Dependency installs, generated build output and oversized assets are therefore not guaranteed to be restorable.

## Restore rules

1. Only paths changed during that turn are touched: modified, deleted, newly created and binary files.
2. Before restoring, the current content is compared with the recorded end-of-turn content. If a file was changed afterwards by the user or another turn, restore refuses to overwrite it and reports the conflicting paths.
3. Working-tree overwrites that support undo return an undo handle so the original content can be recovered.
4. For `dsh-purge`, the client bridges `POST /dsh-purge/rewind`: it restores files first, then requests the conversation rewind. If the rewind request fails, the client attempts to undo the file restoration. Turns without checkpoints keep purge's original conversation-only behavior.

## Host APIs

| Method | Purpose |
| --- | --- |
| `rollbackStatus` | Report checkpoint availability for a turn or session. |
| `rollbackRestore` | Restore pre-turn files for a checkpoint after content verification. |
| `rollbackUndo` | Undo a completed restore and return to the post-turn files. |

These methods use the same routed POST transport and trust fence as other host methods. Restore/undo are writes and enter the per-repository write queue.
