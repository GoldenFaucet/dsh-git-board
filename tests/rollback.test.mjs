/**
 * Per-turn workspace checkpoint tests: real files, real durable blobs.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  installRollback, rollbackStatus, rollbackRestore, rollbackUndo, resetRollbackMemory,
} from '../src/host/rollback.js'

function makeHarness() {
  const base = mkdtempSync(path.join(os.tmpdir(), 'dsh-gsa-rollback-'))
  const home = path.join(base, 'home')
  const workspace = path.join(base, 'workspace')
  mkdirSync(home, { recursive: true })
  mkdirSync(path.join(workspace, 'nested'), { recursive: true })
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  resetRollbackMemory()
  const handlers = new Map()
  const ctx = {
    on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name) },
    get() { return undefined },
  }
  const dispose = installRollback(ctx)
  const session = { id: 'session-rollback-test', header: { cwd: workspace }, delegationDepth: 0 }
  const emit = (event) => handlers.get('session/event')(session, event)
  const beforeTool = async () => handlers.get('tools/pre-execute')({ agent: { id: session.id } }, async () => ({ kind: 'allow' }))
  return {
    base, home, workspace, session, dispose, emit, beforeTool,
    cleanup() {
      try { dispose() } catch { /* ignore */ }
      resetRollbackMemory()
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      rmSync(base, { recursive: true, force: true })
    },
  }
}

test('turn checkpoint restores modified, deleted, created and binary files and undo puts the turn back', async () => {
  const h = makeHarness()
  try {
    const w = h.workspace
    writeFileSync(path.join(w, 'keep.txt'), 'unchanged\n')
    writeFileSync(path.join(w, 'a.txt'), 'before A\n')
    writeFileSync(path.join(w, 'nested', 'b.txt'), 'before B\n')
    writeFileSync(path.join(w, 'deleted.txt'), 'bring me back\n')
    writeFileSync(path.join(w, 'asset.bin'), Buffer.from([0, 1, 2, 3, 4]))
    mkdirSync(path.join(w, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(path.join(w, 'node_modules', 'pkg', 'ignored.js'), 'dep one\n')

    h.emit({ type: 'turn/start', seq: 1, data: { turn: 1 } })
    const decision = await h.beforeTool()
    assert.equal(decision.kind, 'allow')

    // The simulated turn mutates the workspace after the tool gate opened.
    writeFileSync(path.join(w, 'a.txt'), 'after A\n')
    rmSync(path.join(w, 'nested', 'b.txt'))
    writeFileSync(path.join(w, 'deleted.txt'), 'deleted by agent\n')
    writeFileSync(path.join(w, 'created.txt'), 'agent created\n')
    writeFileSync(path.join(w, 'nested', 'new.txt'), 'nested created\n')
    writeFileSync(path.join(w, 'asset.bin'), Buffer.from([0, 9, 9, 9]))
    writeFileSync(path.join(w, 'node_modules', 'pkg', 'ignored.js'), 'dependency cache changed\n')
    h.emit({ type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } })

    const status = await rollbackStatus({ sessionId: h.session.id })
    assert.equal(status.available, true)
    assert.equal(status.latest.turn, 1)
    assert.equal(status.latest.changedCount, 6)

    // A hand edit after the turn to an UNRELATED file is not overwritten.
    writeFileSync(path.join(w, 'hand.txt'), 'user note\n')
    const restored = await rollbackRestore({ sessionId: h.session.id })
    assert.equal(restored.restored, true)
    assert.equal(restored.changed, 6)
    assert.equal(readFileSync(path.join(w, 'a.txt'), 'utf8'), 'before A\n')
    assert.equal(readFileSync(path.join(w, 'nested', 'b.txt'), 'utf8'), 'before B\n')
    assert.equal(readFileSync(path.join(w, 'deleted.txt'), 'utf8'), 'bring me back\n')
    assert.equal(existsSync(path.join(w, 'created.txt')), false)
    assert.equal(existsSync(path.join(w, 'nested', 'new.txt')), false)
    assert.deepEqual(readFileSync(path.join(w, 'asset.bin')), Buffer.from([0, 1, 2, 3, 4]))
    assert.equal(readFileSync(path.join(w, 'keep.txt'), 'utf8'), 'unchanged\n')
    assert.equal(readFileSync(path.join(w, 'hand.txt'), 'utf8'), 'user note\n')
    // Excluded dependency directories are outside the checkpoint scope.
    assert.equal(readFileSync(path.join(w, 'node_modules', 'pkg', 'ignored.js'), 'utf8'), 'dependency cache changed\n')

    const afterRestore = await rollbackStatus({ sessionId: h.session.id })
    assert.equal(afterRestore.available, false)

    const undone = await rollbackUndo({ sessionId: h.session.id })
    assert.equal(undone.direction, 'undo')
    assert.equal(undone.changed, 6)
    assert.equal(readFileSync(path.join(w, 'a.txt'), 'utf8'), 'after A\n')
    assert.equal(existsSync(path.join(w, 'nested', 'b.txt')), false)
    assert.equal(readFileSync(path.join(w, 'deleted.txt'), 'utf8'), 'deleted by agent\n')
    assert.equal(readFileSync(path.join(w, 'created.txt'), 'utf8'), 'agent created\n')
    assert.equal(readFileSync(path.join(w, 'nested', 'new.txt'), 'utf8'), 'nested created\n')
    assert.deepEqual(readFileSync(path.join(w, 'asset.bin')), Buffer.from([0, 9, 9, 9]))
    assert.equal(readFileSync(path.join(w, 'hand.txt'), 'utf8'), 'user note\n')
  } finally {
    h.cleanup()
  }
})

test('rollback refuses to overwrite later edits to the same file, then succeeds once current matches the turn-end state', async () => {
  const h = makeHarness()
  try {
    const w = h.workspace
    writeFileSync(path.join(w, 'a.txt'), 'one\n')
    h.emit({ type: 'turn/start', seq: 1, data: { turn: 1 } })
    await h.beforeTool()
    h.emit({ type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } })
    assert.equal((await rollbackStatus({ sessionId: h.session.id })).latest.changedCount, 0)
    assert.equal((await rollbackRestore({ sessionId: h.session.id })).changed, 0)

    h.emit({ type: 'turn/start', seq: 3, data: { turn: 2 } })
    await h.beforeTool()
    writeFileSync(path.join(w, 'a.txt'), 'turn two edit\n')
    h.emit({ type: 'turn/end', seq: 4, data: { turn: 2, reason: { kind: 'completed' } } })
    const status = await rollbackStatus({ sessionId: h.session.id })
    assert.equal(status.latest.turn, 2)
    assert.equal(status.available, true)

    writeFileSync(path.join(w, 'a.txt'), 'user edited after turn two\n')
    await assert.rejects(rollbackRestore({ sessionId: h.session.id }), (error) => error.code === 'rollback-conflict' && /a\.txt/.test(error.message))
    assert.equal(readFileSync(path.join(w, 'a.txt'), 'utf8'), 'user edited after turn two\n')

    // User brings the file back to the recorded turn-end content: rollback is safe again.
    writeFileSync(path.join(w, 'a.txt'), 'turn two edit\n')
    const restored = await rollbackRestore({ sessionId: h.session.id })
    assert.equal(restored.changed, 1)
    assert.equal(readFileSync(path.join(w, 'a.txt'), 'utf8'), 'one\n')
  } finally {
    h.cleanup()
  }
})

test('subagent sessions and checks without a finished turn create no root checkpoint', async () => {
  const h = makeHarness()
  try {
    const handlers = new Map()
    h.dispose()
    const ctx = { on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name) }, get() { return undefined } }
    const dispose = installRollback(ctx)
    const emit = (session, event) => handlers.get('session/event')(session, event)
    const child = { id: 'child-1', header: { cwd: h.workspace, origin: 'subagent', delegationDepth: 1 } }
    emit(child, { type: 'turn/start', seq: 1, data: { turn: 1 } })
    await assert.rejects(rollbackStatus({ sessionId: 'child-1' }).then((s) => { assert.equal(s.available, false); return rollbackRestore({ sessionId: 'child-1' }) }), /no file checkpoint/)
    emit(h.session, { type: 'turn/start', seq: 1, data: { turn: 1 } })
    await handlers.get('tools/pre-execute')({ agent: { id: h.session.id } }, async () => ({ kind: 'allow' }))
    const during = await rollbackStatus({ sessionId: h.session.id })
    assert.equal(during.latest, null, 'an open turn is not offered for rollback')
    await assert.rejects(rollbackRestore({ sessionId: h.session.id }), /no file checkpoint/)
    dispose()
  } finally {
    h.cleanup()
  }
})

test('durable checkpoint survives plugin reinstall: a fresh process-level cache can still restore', async () => {
  const h = makeHarness()
  try {
    const w = h.workspace
    writeFileSync(path.join(w, 'a.txt'), 'baseline\n')
    h.emit({ type: 'turn/start', seq: 1, data: { turn: 1 } })
    await h.beforeTool()
    writeFileSync(path.join(w, 'a.txt'), 'changed\n')
    h.emit({ type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } })
    await rollbackStatus({ sessionId: h.session.id })
    h.dispose()
    resetRollbackMemory() // simulates a new Host process reading the same DSH_HOME
    const status = await rollbackStatus({ sessionId: h.session.id })
    assert.equal(status.available, true)
    const restored = await rollbackRestore({ sessionId: h.session.id })
    assert.equal(restored.turn, 1)
    assert.equal(readFileSync(path.join(w, 'a.txt'), 'utf8'), 'baseline\n')
  } finally {
    h.cleanup()
  }
})
