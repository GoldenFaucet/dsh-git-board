/**
 * Durable per-turn workspace checkpoints and precise "undo to this point".
 *
 * This module is the stable public barrel for the implementation under
 * ./rollback/: storage/GC (store.js), blob snapshots (capture.js), read-only
 * diffs (diff.js), session hooks (session.js), restore (restore.js) and
 * status/inventory management (query.js). The export names below are the
 * original rollback.js API and stay unchanged for callers and tests.
 */
export {
  MAX_FILE_BYTES, EXCLUDED_DIRS, REWIND_PREFIX, MAX_HASH_CACHE_ENTRIES,
  resetRollbackMemory, collectRollbackGarbage,
} from './rollback/store.js'
export { installRollback, wrapSessionDeriveMessages } from './rollback/session.js'
export { rollbackToPoint, rollbackRestore, rollbackRestoreFiles } from './rollback/restore.js'
export { rollbackTurnFiles, rollbackTurnDiff } from './rollback/diff.js'
export {
  rollbackStatus, rollbackDelete, rollbackClear, rollbackInventory, rollbackConfigGet, rollbackConfigSet,
} from './rollback/query.js'
