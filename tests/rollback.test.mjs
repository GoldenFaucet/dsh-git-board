/**
 * Precise undo-to-point tests: durable workspace checkpoints, multi-turn
 * restore, overwrite protection, session surface truncation and failure undo.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  installRollback, rollbackStatus, rollbackToPoint, rollbackRestore, resetRollbackMemory,
  collectRollbackGarbage,
  rollbackTurnFiles, rollbackTurnDiff,
  rollbackDelete, rollbackClear, rollbackInventory, rollbackRestoreFiles, rollbackConfigGet, rollbackConfigSet,
} from '../src/host/rollback.js'

const hasGit = spawnSync('git', ['--version'], { windowsHide: true, stdio: 'ignore' }).status === 0

/** Content of rewinds.json (or null when absent), so a file restore can prove it never wrote one. */
function rewindsSnapshot(h) {
  for (const candidate of [
    path.join(h.home, 'plugin-data', 'dsh-git-board', 'rollback', 'rewinds.json'),
    path.join(h.home, 'plugin-data', 'dsh-git-board', 'rewinds.json'),
  ]) {
    if (existsSync(candidate)) return readFileSync(candidate, 'utf8')
  }
  return null
}

function makeFakeSession(id, cwd) {
  const events = []
  const surface = { nodes: [] }
  let appendFailure = null
  const session = {
    id,
    header: { id, cwd },
    surface,
    get seq() { return events.length },
    snapshotEvents(from = 0, to = events.length) { return events.slice(from, to) },
    async readEvents(from = 0, to = events.length) { return events.slice(from, to) },
    append(type, data, opts) {
      if (appendFailure !== null) throw appendFailure
      const seq = events.length
      const event = {
        type, seq, time: Date.now(), data: structuredClone(data),
        ...(opts === undefined ? {} : structuredClone(opts)),
      }
      if (opts !== undefined && opts !== null && typeof opts.surfaceOp === 'object' && opts.surfaceOp !== null) {
        const { startSeq, endSeq } = opts.surfaceOp
        const startIdx = surface.nodes.indexOf(startSeq)
        const endIdx = surface.nodes.indexOf(endSeq)
        if (startIdx < 0 || endIdx < startIdx) throw new Error('surface replace range is not on the surface')
        const shadowed = surface.nodes.slice(startIdx, endIdx + 1)
        const sources = new Set(opts.sourceEventSeqs || [])
        for (const seqNo of shadowed) {
          if (!sources.has(seqNo)) throw new Error('missing shadowed source seq ' + seqNo)
        }
        surface.nodes.splice(startIdx, endIdx - startIdx + 1, seq)
      } else if (opts !== undefined && opts !== null && opts.surfaceOp === 'append') {
        surface.nodes.push(seq)
      }
      events.push(event)
      return event
    },
    deriveMessages() {
      return surface.nodes.map((seq) => events[seq]).filter((event) => event !== undefined
        && (event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'tool/result'))
        .map((event) => {
          if (event.type === 'user/message') return event.data
          return event.data.message
        })
    },
    failAppend(error) { appendFailure = error },
  }
  return session
}

function makeHarness() {
  const base = mkdtempSync(path.join(os.tmpdir(), 'dsh-gsa-rollback-'))
  const home = path.join(base, 'home')
  const workspace = path.join(base, 'workspace')
  mkdirSync(home, { recursive: true })
  mkdirSync(path.join(workspace, 'nested'), { recursive: true })
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  resetRollbackMemory()
  const sessionId = 'session-rollback-test'
  const session = makeFakeSession(sessionId, workspace)
  const sessionsById = new Map([[sessionId, session]])
  const sessions = {
    get(id) { return sessionsById.get(id) },
    list() { return [...sessionsById.values()] },
    async flush() { return true },
  }
  let handlers = new Map()
  let dispose = () => {}
  const install = () => {
    handlers = new Map()
    dispose = installRollback({
      on(name, fn) { handlers.set(name, fn); return () => { if (handlers.get(name) === fn) handlers.delete(name) } },
      get(name) { if (name === 'sessions') return sessions; return undefined },
    })
  }
  install()
  const emitTo = (target, event) => {
    const handler = handlers.get('session/event')
    if (handler !== undefined) handler(target, event)
  }
  const append = (target, type, data, opts) => {
    const event = target.append(type, data, opts)
    emitTo(target, event)
    return event
  }
  const child = { id: 'child-1', header: { id: 'child-1', cwd: workspace, origin: 'subagent' }, delegationDepth: 1 }
  const h = {
    base, home, workspace, session, child,
    get handlers() { return handlers },
    turnStart(turn) { return append(session, 'turn/start', { turn }) },
    turnEnd(turn, reason = 'completed') { return append(session, 'turn/end', { turn, reason: { kind: reason } }) },
    userMessage(id, text) {
      return append(session, 'user/message', {
        id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' },
      }, { surfaceOp: 'append' })
    },
    assistantMessage(id, text, turn = 1, step = 1) {
      return append(session, 'assistant/message', {
        turn, step,
        message: { id, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'p', model: 'm' } },
        stream: [],
      }, { surfaceOp: 'append' })
    },
    async beforeTool() {
      const handler = handlers.get('tools/pre-execute')
      assert.ok(handler !== undefined, 'tools/pre-execute handler must be installed')
      return handler({ agent: { id: session.id } }, async () => ({ kind: 'allow' }))
    },
    emitChild(event) { emitTo(child, event) },
    addSession(id, cwd = workspace) {
      const extra = makeFakeSession(id, cwd)
      sessionsById.set(id, extra)
      return extra
    },
    async runTurnFor(target, turn, { messageId, text, mutate }) {
      append(target, 'turn/start', { turn })
      const handler = handlers.get('tools/pre-execute')
      assert.ok(handler !== undefined, 'tools/pre-execute handler must be installed')
      await handler({ agent: { id: target.id } }, async () => ({ kind: 'allow' }))
      append(target, 'user/message', {
        id: messageId, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' },
      }, { surfaceOp: 'append' })
      if (mutate !== undefined) mutate()
      append(target, 'turn/end', { turn, reason: { kind: 'completed' } })
      await rollbackStatus({ sessionId: target.id })
    },
    async runTurn(turn, options) {
      return h.runTurnFor(session, turn, options)
    },
    reinstall() {
      dispose()
      resetRollbackMemory()
      install()
    },
    cleanup() {
      try { dispose() } catch { /* ignore */ }
      resetRollbackMemory()
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      rmSync(base, { recursive: true, force: true })
    },
  }
  return h
}

test('multi-turn undo to a message restores files through the target turn, truncates the session surface and fills the original text', async () => {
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

    await h.runTurn(1, {
      messageId: 'msg-1', text: 'first prompt',
      mutate() {
        writeFileSync(path.join(w, 'a.txt'), 'after A\n')
        rmSync(path.join(w, 'nested', 'b.txt'))
        writeFileSync(path.join(w, 'deleted.txt'), 'deleted by agent\n')
        writeFileSync(path.join(w, 'created.txt'), 'agent created\n')
        writeFileSync(path.join(w, 'nested', 'new.txt'), 'nested created\n')
        writeFileSync(path.join(w, 'asset.bin'), Buffer.from([0, 9, 9, 9]))
        writeFileSync(path.join(w, 'node_modules', 'pkg', 'ignored.js'), 'dependency cache changed\n')
      },
    })
    const msg2 = (await (async () => {
      h.turnStart(2)
      await h.beforeTool()
      const event = h.userMessage('msg-2', 'second prompt')
      h.assistantMessage('assistant-2', 'second answer', 2, 1)
      writeFileSync(path.join(w, 'a.txt'), 'turn two A\n')
      writeFileSync(path.join(w, 'two.txt'), 'turn two created\n')
      h.turnEnd(2)
      await rollbackStatus({ sessionId: h.session.id })
      return event
    })())
    await h.runTurn(3, {
      messageId: 'msg-3', text: 'third prompt',
      mutate() { writeFileSync(path.join(w, 'three.txt'), 'turn three\n') },
    })

    const before = await rollbackStatus({ sessionId: h.session.id })
    assert.equal(before.latest.turn, 3)
    assert.equal(before.latest.messageId, 'msg-3')
    assert.deepEqual(before.hiddenTurns, [])
    assert.ok(before.checkpoints.some((item) => item.messageId === 'msg-1' && item.messageText === 'first prompt'))

    // Unrelated hand edits survive.
    writeFileSync(path.join(w, 'hand.txt'), 'user note\n')
    const restored = await rollbackToPoint({ sessionId: h.session.id, messageId: 'msg-2' })
    assert.equal(restored.restored, true)
    assert.equal(restored.truncated, true)
    assert.equal(restored.turn, 2)
    assert.equal(restored.messageId, 'msg-2')
    assert.equal(restored.text, 'second prompt')
    assert.equal(restored.changed, 3)
    assert.deepEqual(restored.files, ['a.txt', 'three.txt', 'two.txt'])
    assert.deepEqual(restored.hiddenTurns, [2, 3])

    // State before turn 2 equals the end of turn 1.
    assert.equal(readFileSync(path.join(w, 'a.txt'), 'utf8'), 'after A\n')
    assert.equal(existsSync(path.join(w, 'two.txt')), false)
    assert.equal(existsSync(path.join(w, 'three.txt')), false)
    assert.equal(existsSync(path.join(w, 'deleted.txt')), true)
    assert.equal(readFileSync(path.join(w, 'created.txt'), 'utf8'), 'agent created\n')
    assert.deepEqual(readFileSync(path.join(w, 'asset.bin')), Buffer.from([0, 9, 9, 9]))
    assert.equal(readFileSync(path.join(w, 'hand.txt'), 'utf8'), 'user note\n')
    assert.equal(readFileSync(path.join(w, 'node_modules', 'pkg', 'ignored.js'), 'utf8'), 'dependency cache changed\n')

    const last = h.session.snapshotEvents().at(-1)
    assert.equal(last.type, 'user/message')
    assert.match(last.data.id, /^board-rewind-/)
    assert.deepEqual(last.surfaceOp, { op: 'replace', startSeq: msg2.seq, endSeq: msg2.seq + 4 })
    assert.ok(last.sourceEventSeqs.includes(msg2.seq))
    const derived = h.session.deriveMessages()
    assert.equal(derived.some((message) => message.id.startsWith('board-rewind-')), false, 'rewind marker stays out of model history')
    assert.equal(derived.some((message) => message.id === 'assistant-2' || message.content?.some?.((block) => block.text === 'second prompt')), false)
    assert.ok(derived.some((message) => message.id === 'msg-1'), 'earlier messages remain in model history')

    const after = await rollbackStatus({ sessionId: h.session.id })
    assert.equal(after.latest.turn, 1, 'turn 1 is still an available checkpoint')
    assert.deepEqual(after.hiddenTurns, [2, 3])

    // Rewinding the remaining turn reaches the baseline and hides turn 1 too.
    const first = await rollbackToPoint({ sessionId: h.session.id, turn: 1 })
    assert.equal(first.turn, 1)
    assert.equal(first.text, 'first prompt')
    assert.deepEqual(first.hiddenTurns, [1, 2, 3])
    assert.equal(readFileSync(path.join(w, 'a.txt'), 'utf8'), 'before A\n')
    assert.equal(readFileSync(path.join(w, 'nested', 'b.txt'), 'utf8'), 'before B\n')
    assert.equal(readFileSync(path.join(w, 'deleted.txt'), 'utf8'), 'bring me back\n')
    assert.equal(existsSync(path.join(w, 'created.txt')), false)
    assert.equal(existsSync(path.join(w, 'two.txt')), false)
    assert.equal(existsSync(path.join(w, 'three.txt')), false)
    assert.equal(readFileSync(path.join(w, 'keep.txt'), 'utf8'), 'unchanged\n')
    assert.equal(readFileSync(path.join(w, 'hand.txt'), 'utf8'), 'user note\n')
    assert.equal((await rollbackStatus({ sessionId: h.session.id })).available, false)
  } finally {
    h.cleanup()
  }
})

test('rollbackTurnFiles and rollbackTurnDiff inspect per-turn added, modified and deleted files', async () => {
  const h = makeHarness()
  try {
    writeFileSync(path.join(h.workspace, 'keep.txt'), 'line1\nline2\n', 'utf8')
    writeFileSync(path.join(h.workspace, 'gone.txt'), 'to delete\n', 'utf8')

    await h.runTurn(1, {
      messageId: 'm1',
      text: 'first edit',
      mutate() {
        writeFileSync(path.join(h.workspace, 'keep.txt'), 'line1\nline2 updated\n', 'utf8')
        writeFileSync(path.join(h.workspace, 'added.txt'), 'new file\n', 'utf8')
        rmSync(path.join(h.workspace, 'gone.txt'))
      },
    })

    const listed = await rollbackTurnFiles({ sessionId: h.session.id, turn: 1 })
    assert.equal(listed.checkpoint.turn, 1)
    assert.deepEqual(
      listed.files.map((item) => ({ path: item.path, change: item.change, exists: item.exists })),
      [
        { path: 'added.txt', change: 'added', exists: true },
        { path: 'gone.txt', change: 'deleted', exists: false },
        { path: 'keep.txt', change: 'modified', exists: true },
      ],
    )

    const modDiff = await rollbackTurnDiff({ sessionId: h.session.id, turn: 1, path: 'keep.txt' })
    assert.equal(modDiff.change, 'modified')
    assert.equal(modDiff.binary, false)
    assert.match(modDiff.patch, /diff --git a\/keep\.txt b\/keep\.txt/)
    assert.match(modDiff.patch, /-line2/)
    assert.match(modDiff.patch, /\+line2 updated/)

    const addDiff = await rollbackTurnDiff({ sessionId: h.session.id, turn: 1, path: 'added.txt' })
    assert.equal(addDiff.change, 'added')
    assert.match(addDiff.patch, /new file mode/)
    assert.match(addDiff.patch, /\+new file/)

    const delDiff = await rollbackTurnDiff({ sessionId: h.session.id, turn: 1, path: 'gone.txt' })
    assert.equal(delDiff.change, 'deleted')
    assert.match(delDiff.patch, /deleted file mode/)
    assert.match(delDiff.patch, /-to delete/)
  } finally {
    h.cleanup()
  }
})

test('undo to a point refuses to overwrite later edits, lists missing/edited conflicts, then succeeds once content matches', async () => {
  const h = makeHarness()
  try {
    const w = h.workspace
    writeFileSync(path.join(w, 'a.txt'), 'one\n')
    await h.runTurn(1, {
      messageId: 'msg-1', text: 'turn one',
      mutate() { writeFileSync(path.join(w, 'a.txt'), 'two\n') },
    })
    await h.runTurn(2, {
      messageId: 'msg-2', text: 'turn two',
      mutate() {
        writeFileSync(path.join(w, 'a.txt'), 'three\n')
        writeFileSync(path.join(w, 'b.txt'), 'new in two\n')
      },
    })
    const eventCount = h.session.snapshotEvents().length
    const surfaces = h.session.surface.nodes.slice()

    writeFileSync(path.join(w, 'a.txt'), 'user edited afterwards\n')
    await assert.rejects(
      rollbackToPoint({ sessionId: h.session.id, messageId: 'msg-1' }),
      (error) => error.code === 'rollback-conflict' && /a\.txt/.test(error.message),
    )
    assert.equal(readFileSync(path.join(w, 'a.txt'), 'utf8'), 'user edited afterwards\n')
    assert.equal(existsSync(path.join(w, 'b.txt')), true)
    assert.equal(h.session.snapshotEvents().length, eventCount, 'a conflict appends no truncation marker')
    assert.deepEqual(h.session.surface.nodes, surfaces)
    assert.deepEqual((await rollbackStatus({ sessionId: h.session.id })).hiddenTurns, [])

    writeFileSync(path.join(w, 'a.txt'), 'three\n')
    const restored = await rollbackToPoint({ sessionId: h.session.id, messageId: 'msg-1' })
    assert.equal(restored.changed, 2)
    assert.equal(readFileSync(path.join(w, 'a.txt'), 'utf8'), 'one\n')
    assert.equal(existsSync(path.join(w, 'b.txt')), false)
    assert.deepEqual(restored.hiddenTurns, [1, 2])

    // A plain latest restore alias still works for compatibility.
    writeFileSync(path.join(w, 'a.txt'), 'one\n')
    await assert.rejects(rollbackRestore({ sessionId: h.session.id }), (error) => error.code === 'no-checkpoint')
  } finally {
    h.cleanup()
  }
})

test('a failed conversation truncation restores the workspace files to the post-turn state and keeps the checkpoint', async () => {
  const h = makeHarness()
  try {
    const w = h.workspace
    writeFileSync(path.join(w, 'a.txt'), 'baseline\n')
    writeFileSync(path.join(w, 'keep.txt'), 'keep\n')
    await h.runTurn(1, {
      messageId: 'msg-1', text: 'turn one',
      mutate() {
        writeFileSync(path.join(w, 'a.txt'), 'agent changed\n')
        writeFileSync(path.join(w, 'created.txt'), 'agent created\n')
      },
    })
    const eventCount = h.session.snapshotEvents().length
    h.session.failAppend(new Error('session append rejected'))
    await assert.rejects(
      rollbackToPoint({ sessionId: h.session.id, messageId: 'msg-1' }),
      (error) => error.code === 'rollback-truncate-failed' && /session append rejected/.test(error.message),
    )
    assert.equal(readFileSync(path.join(w, 'a.txt'), 'utf8'), 'agent changed\n', 'files return to the post-turn state')
    assert.equal(readFileSync(path.join(w, 'created.txt'), 'utf8'), 'agent created\n')
    assert.equal(readFileSync(path.join(w, 'keep.txt'), 'utf8'), 'keep\n')
    assert.equal(h.session.snapshotEvents().length, eventCount)
    const status = await rollbackStatus({ sessionId: h.session.id })
    assert.equal(status.available, true, 'the checkpoint stays available after a failed truncation')
    assert.equal(status.latest.turn, 1)
    assert.deepEqual(status.hiddenTurns, [])

    h.session.failAppend(null)
    const restored = await rollbackToPoint({ sessionId: h.session.id, messageId: 'msg-1' })
    assert.equal(restored.text, 'turn one')
    assert.equal(readFileSync(path.join(w, 'a.txt'), 'utf8'), 'baseline\n')
    assert.equal(existsSync(path.join(w, 'created.txt')), false)
    assert.deepEqual(restored.hiddenTurns, [1])
  } finally {
    h.cleanup()
  }
})

test('subagent sessions and open turns offer no checkpoint; durable checkpoints survive a host reload', async () => {
  const h = makeHarness()
  try {
    h.emitChild({ type: 'turn/start', seq: 1, data: { turn: 1 } })
    const childStatus = await rollbackStatus({ sessionId: 'child-1' })
    assert.equal(childStatus.available, false)
    await assert.rejects(rollbackToPoint({ sessionId: 'child-1' }), /no file checkpoint/)

    h.turnStart(1)
    await h.beforeTool()
    const during = await rollbackStatus({ sessionId: h.session.id })
    assert.equal(during.latest, null, 'an open turn is not offered for rollback')
    await assert.rejects(rollbackToPoint({ sessionId: h.session.id }), /no file checkpoint/)
    h.turnEnd(1)
    await rollbackStatus({ sessionId: h.session.id })

    writeFileSync(path.join(h.workspace, 'durable.txt'), 'persisted\n')
    h.turnStart(2)
    await h.beforeTool()
    h.userMessage('msg-2', 'durable prompt')
    writeFileSync(path.join(h.workspace, 'durable.txt'), 'changed\n')
    h.turnEnd(2)
    await rollbackStatus({ sessionId: h.session.id })

    h.reinstall()
    const status = await rollbackStatus({ sessionId: h.session.id })
    assert.equal(status.available, true)
    assert.equal(status.latest.turn, 2)
    assert.equal(status.latest.messageId, 'msg-2')
    const restored = await rollbackToPoint({ sessionId: h.session.id, messageId: 'msg-2' })
    assert.equal(restored.turn, 2)
    assert.equal(restored.text, 'durable prompt')
    assert.equal(readFileSync(path.join(h.workspace, 'durable.txt'), 'utf8'), 'persisted\n')
  } finally {
    h.cleanup()
  }
})

test('GC reclaims expired checkpoints and orphan blobs while preserving rewinds.json and active blobs', async () => {
  const h = makeHarness()
  try {
    const w = h.workspace
    writeFileSync(path.join(w, 'keep.txt'), 'stays referenced\n')
    writeFileSync(path.join(w, 'ephemeral.txt'), 'v1\n')
    await h.runTurn(1, {
      messageId: 'msg-1', text: 'turn one',
      mutate() {
        writeFileSync(path.join(w, 'ephemeral.txt'), 'v2\n')
        mkdirSync(path.join(w, 'tempdir', 'deep'), { recursive: true })
        writeFileSync(path.join(w, 'tempdir', 'deep', 'created.txt'), 'gone on rewind\n')
      },
    })
    await h.runTurn(2, {
      messageId: 'msg-2', text: 'turn two',
      mutate() { writeFileSync(path.join(w, 'ephemeral.txt'), 'v3\n') },
    })

    // Rewinding turn 2 removes its manifest and makes its unique blob eligible for GC.
    await rollbackToPoint({ sessionId: h.session.id, messageId: 'msg-2' })
    const gc1 = await collectRollbackGarbage({ force: true, blobGraceMs: 0 })
    assert.equal(gc1.skipped, false)
    assert.ok(gc1.deletedBlobs >= 1, 'orphan blob from rewound turn 2 must be reclaimed')

    // Turn 1 is still intact and restorable, and rewinding cleans up empty parent dirs.
    const r1 = await rollbackToPoint({ sessionId: h.session.id, messageId: 'msg-1' })
    assert.equal(r1.restored, true)
    assert.equal(existsSync(path.join(w, 'tempdir')), false, 'empty parent directories created during turn are pruned')

    // Rewind manifest files are deleted immediately; rewinds.json stays intact after expiry GC.
    const gc2 = await collectRollbackGarbage({ force: true, retentionMs: 0, blobGraceMs: 0 })
    assert.equal(gc2.skipped, false)
    const status = await rollbackStatus({ sessionId: h.session.id })
    assert.deepEqual(status.hiddenTurns, [1, 2], 'rewinds.json survives GC so hidden turns persist')
  } finally {
    h.cleanup()
  }
})

test('resumed sessions that never fired session/created still wrap deriveMessages on first event', async () => {
  const h = makeHarness()
  try {
    const late = makeFakeSession('late-resumed-session', h.workspace)
    late.append('user/message', { id: 'board-rewind-old-1', role: 'user', content: [], source: { kind: 'user' } }, { surfaceOp: 'append' })
    late.append('user/message', { id: 'real-1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
    // Simulate a lazily loaded session receiving its first event without session/created.
    const handler = h.handlers.get('session/event')
    handler(late, { type: 'turn/start', seq: 2, data: { turn: 1 } })
    const derived = late.deriveMessages()
    assert.equal(derived.some((m) => m.id === 'board-rewind-old-1'), false)
    assert.equal(derived.some((m) => m.id === 'real-1'), true)
  } finally {
    h.cleanup()
  }
})

test('a plain non-Git workspace uses Shadow Git without creating a .git directory', async () => {
  const h = makeHarness()
  try {
    const w = h.workspace
    writeFileSync(path.join(w, 'a.txt'), 'before\n')
    await h.runTurn(1, {
      messageId: 'shadow-msg-1', text: 'shadow snapshot',
      mutate() {
        writeFileSync(path.join(w, 'a.txt'), 'after\n')
        writeFileSync(path.join(w, 'added.txt'), 'created\n')
      },
    })

    assert.equal(existsSync(path.join(w, '.git')), false, 'plain workspace must not gain a .git directory')
    const status = await rollbackStatus({ sessionId: h.session.id })
    const checkpoint = status.checkpoints.find((item) => item.turn === 1)
    assert.ok(checkpoint !== undefined, 'turn 1 checkpoint exists')
    assert.equal(checkpoint.sessionId, h.session.id)
    assert.equal(checkpoint.workspaceRoot, w)
    assert.equal(typeof checkpoint.changedCount, 'number')
    assert.equal(typeof checkpoint.sizeBytes, 'number')
    assert.equal(checkpoint.engine, hasGit ? 'shadow-git' : 'file-blobs')
    assert.equal(status.storage.engine, hasGit ? 'shadow-git' : 'file-blobs')
    assert.equal(typeof status.storage.root, 'string')
    assert.ok(status.storage.totalCount >= 1)
    assert.ok(status.storage.totalBytes > 0)

    const listed = await rollbackTurnFiles({ sessionId: h.session.id, turn: 1 })
    assert.deepEqual(
      listed.files.map((item) => ({ path: item.path, change: item.change })),
      [
        { path: 'a.txt', change: 'modified' },
        { path: 'added.txt', change: 'added' },
      ],
    )
    const diff = await rollbackTurnDiff({ sessionId: h.session.id, turn: 1, path: 'a.txt' })
    assert.equal(diff.change, 'modified')
    assert.equal(diff.binary, false)
    assert.match(diff.patch, /-before/)
    assert.match(diff.patch, /\+after/)
  } finally {
    h.cleanup()
  }
})

test('rollbackStatus with cwd and repo scope aggregates checkpoints across sessions', async () => {
  const h = makeHarness()
  try {
    const w = h.workspace
    writeFileSync(path.join(w, 'a.txt'), 'a0\n')
    writeFileSync(path.join(w, 'b.txt'), 'b0\n')
    await h.runTurn(1, {
      messageId: 'repo-msg-1', text: 'first session',
      mutate() { writeFileSync(path.join(w, 'a.txt'), 'a1\n') },
    })
    const second = h.addSession('session-rollback-repo-two', w)
    await h.runTurnFor(second, 1, {
      messageId: 'repo-msg-2', text: 'second session',
      mutate() { writeFileSync(path.join(w, 'b.txt'), 'b1\n') },
    })

    const sessionScoped = await rollbackStatus({ sessionId: h.session.id })
    assert.equal(sessionScoped.checkpoints.length, 1, 'session scope keeps one session isolated')

    const repo = await rollbackStatus({ cwd: w, scope: 'repo' })
    assert.equal(repo.scope, 'repo')
    assert.ok(repo.checkpoints.length >= 2)
    assert.deepEqual(
      new Set(repo.checkpoints.map((item) => item.sessionId)),
      new Set([h.session.id, second.id]),
    )
    for (const item of repo.checkpoints) {
      assert.equal(item.workspaceRoot, w)
      assert.equal(typeof item.engine, 'string')
      assert.equal(typeof item.changedCount, 'number')
      assert.equal(typeof item.sizeBytes, 'number')
    }
    assert.equal(typeof repo.storage.engine, 'string')
    assert.equal(typeof repo.storage.root, 'string')
    assert.ok(repo.storage.totalCount >= 2)
    assert.equal(typeof repo.storage.totalBytes, 'number')
    assert.ok(repo.storage.totalBytes > 0)
  } finally {
    h.cleanup()
  }
})

test('rollbackRestoreFiles restores one file and a whole turn without truncating the conversation or consuming the checkpoint', async () => {
  const h = makeHarness()
  try {
    const w = h.workspace
    writeFileSync(path.join(w, 'a.txt'), 'before A\n')
    writeFileSync(path.join(w, 'b.txt'), 'before B\n')
    await h.runTurn(1, {
      messageId: 'files-msg-1', text: 'edit two files',
      mutate() {
        writeFileSync(path.join(w, 'a.txt'), 'after A\n')
        writeFileSync(path.join(w, 'b.txt'), 'after B\n')
        writeFileSync(path.join(w, 'created.txt'), 'created in turn\n')
      },
    })

    const status = await rollbackStatus({ sessionId: h.session.id })
    const checkpoint = status.checkpoints.find((item) => item.turn === 1)
    assert.ok(checkpoint !== undefined)
    const eventsBefore = h.session.snapshotEvents().length
    const surfaceBefore = h.session.surface.nodes.slice()
    const rewindsBefore = rewindsSnapshot(h)

    const single = await rollbackRestoreFiles({ sessionId: h.session.id, checkpointId: checkpoint.id, paths: ['a.txt'] })
    assert.equal(single.checkpointId, checkpoint.id)
    assert.deepEqual(single.restoredPaths.map((item) => item.replace(/\\/g, '/')), ['a.txt'])
    assert.equal(readFileSync(path.join(w, 'a.txt'), 'utf8'), 'before A\n')
    assert.equal(readFileSync(path.join(w, 'b.txt'), 'utf8'), 'after B\n')
    assert.equal(readFileSync(path.join(w, 'created.txt'), 'utf8'), 'created in turn\n')
    const afterSingle = await rollbackStatus({ sessionId: h.session.id })
    assert.deepEqual(afterSingle.hiddenTurns, [])
    assert.deepEqual(afterSingle.hiddenRanges ?? [], [])
    assert.equal(h.session.snapshotEvents().length, eventsBefore, 'file restore appends no truncation marker')
    assert.deepEqual(h.session.surface.nodes, surfaceBefore)
    assert.equal(rewindsSnapshot(h), rewindsBefore, 'single-file restore writes no rewinds.json')

    const whole = await rollbackRestoreFiles({ sessionId: h.session.id, checkpointId: checkpoint.id })
    assert.equal(whole.checkpointId, checkpoint.id)
    const wholePaths = whole.restoredPaths.map((item) => item.replace(/\\/g, '/'))
    assert.ok(wholePaths.includes('a.txt'))
    assert.ok(wholePaths.includes('b.txt'))
    assert.equal(readFileSync(path.join(w, 'a.txt'), 'utf8'), 'before A\n')
    assert.equal(readFileSync(path.join(w, 'b.txt'), 'utf8'), 'before B\n')
    assert.equal(existsSync(path.join(w, 'created.txt')), false, 'whole-turn restore removes files created in the turn')
    const afterWhole = await rollbackStatus({ sessionId: h.session.id })
    assert.deepEqual(afterWhole.hiddenTurns, [])
    assert.deepEqual(afterWhole.hiddenRanges ?? [], [])
    assert.equal(h.session.snapshotEvents().length, eventsBefore)
    assert.deepEqual(h.session.surface.nodes, surfaceBefore)
    assert.ok(afterWhole.checkpoints.some((item) => item.id === checkpoint.id), 'checkpoint stays available after file restore')
    assert.equal(rewindsSnapshot(h), rewindsBefore, 'whole-turn restore writes no rewinds.json')
  } finally {
    h.cleanup()
  }
})

test('rollbackDelete removes one checkpoint and rollbackClear empties a repository', async () => {
  const h = makeHarness()
  try {
    const w = h.workspace
    await h.runTurn(1, {
      messageId: 'manage-msg-1', text: 'first',
      mutate() { writeFileSync(path.join(w, 'one.txt'), '1\n') },
    })
    await h.runTurn(2, {
      messageId: 'manage-msg-2', text: 'second',
      mutate() { writeFileSync(path.join(w, 'two.txt'), '2\n') },
    })

    const before = await rollbackStatus({ sessionId: h.session.id })
    assert.equal(before.checkpoints.length, 2)
    const target = before.checkpoints.find((item) => item.turn === 1)
    assert.ok(target !== undefined)
    const deleted = await rollbackDelete({ sessionId: h.session.id, checkpointId: target.id })
    assert.equal(deleted.deleted, true)
    assert.equal(deleted.checkpointId, target.id)
    assert.equal(typeof deleted.storage.totalCount, 'number')
    const afterDelete = await rollbackStatus({ sessionId: h.session.id })
    assert.deepEqual(afterDelete.checkpoints.map((item) => item.turn), [2])
    assert.equal(afterDelete.checkpoints.some((item) => item.id === target.id), false)

    const second = h.addSession('session-rollback-clear-two', w)
    await h.runTurnFor(second, 1, {
      messageId: 'manage-msg-3', text: 'other session',
      mutate() { writeFileSync(path.join(w, 'three.txt'), '3\n') },
    })
    const repoBefore = await rollbackStatus({ cwd: w, scope: 'repo' })
    assert.ok(repoBefore.checkpoints.length >= 2)

    const cleared = await rollbackClear({ scope: 'repo', cwd: w })
    assert.ok(cleared.removedCount >= 2)
    assert.equal(cleared.storage.totalCount, 0)
    const repoAfter = await rollbackStatus({ cwd: w, scope: 'repo' })
    assert.equal(repoAfter.checkpoints.length, 0)
    assert.equal(repoAfter.storage.totalCount, 0)

    const expired = await rollbackClear({ expiredOnly: true })
    assert.equal(typeof expired.removedCount, 'number')
    assert.equal(typeof expired.storage.totalCount, 'number')
  } finally {
    h.cleanup()
  }
})

test('rollbackConfigGet/Set expose retention defaults, persist updates and reject invalid values with 400', async () => {
  const h = makeHarness()
  try {
    const defaults = await rollbackConfigGet({})
    assert.equal(defaults.maxCheckpoints, 24)
    assert.equal(defaults.retentionDays, 30)
    assert.equal(typeof defaults.storage.totalCount, 'number')

    const updated = await rollbackConfigSet({ maxCheckpoints: 10, retentionDays: 7 })
    assert.equal(updated.maxCheckpoints, 10)
    assert.equal(updated.retentionDays, 7)
    assert.equal(typeof updated.storage.totalCount, 'number')
    const reread = await rollbackConfigGet({})
    assert.equal(reread.maxCheckpoints, 10)
    assert.equal(reread.retentionDays, 7)

    for (const payload of [
      { maxCheckpoints: 0 },
      { maxCheckpoints: 999 },
      { retentionDays: 0 },
      { retentionDays: -1 },
    ]) {
      await assert.rejects(
        rollbackConfigSet(payload),
        (error) => error.status === 400,
        'invalid config must be rejected with 400: ' + JSON.stringify(payload),
      )
    }
    const unchanged = await rollbackConfigGet({})
    assert.equal(unchanged.maxCheckpoints, 10)
    assert.equal(unchanged.retentionDays, 7)
  } finally {
    h.cleanup()
  }
})

test('rollbackInventory aggregates workspaces and sessions and reflects scoped rollbackClear', async () => {
  const h = makeHarness()
  const wsB = mkdtempSync(path.join(os.tmpdir(), 'dsh-rb-inv-b-'))
  const tick = () => new Promise((resolve) => setTimeout(resolve, 15))
  try {
    const wsA = h.workspace
    const longMessyText = '  fix   the   bug\n\t' + 'x'.repeat(90)
    await h.runTurn(1, {
      messageId: 'inv-msg-1', text: longMessyText,
      mutate() { writeFileSync(path.join(wsA, 'a1.txt'), 'a1\n') },
    })
    await tick()

    // On Windows, verify cross-case workspace paths merge into a single workspace entry.
    const wsAAltCase = process.platform === 'win32'
      ? (wsA === wsA.toUpperCase() ? wsA.toLowerCase() : wsA.toUpperCase())
      : wsA
    const s2 = h.addSession('session-inv-two', wsAAltCase)
    await h.runTurnFor(s2, 1, {
      messageId: 'inv-msg-2', text: 'second session in wsA',
      mutate() { writeFileSync(path.join(wsA, 'a2.txt'), 'a2\n') },
    })
    await tick()

    const s3 = h.addSession('session-inv-three', wsB)
    await h.runTurnFor(s3, 1, {
      messageId: 'inv-msg-3', text: 'first in workspace B',
      mutate() { writeFileSync(path.join(wsB, 'b1.txt'), 'b1\n') },
    })
    await tick()
    await h.runTurnFor(s3, 2, {
      messageId: 'inv-msg-4', text: 'latest in workspace B',
      mutate() { writeFileSync(path.join(wsB, 'b2.txt'), 'b2\n') },
    })

    const inv = await rollbackInventory()
    assert.equal(inv.storage.totalCount, 4)
    assert.equal(typeof inv.storage.totalBytes, 'number')
    assert.equal(inv.workspaces.length, 2, 'cross-case wsA paths merge into one workspace')
    assert.equal(inv.workspaces[0].count, 2)
    assert.equal(inv.workspaces[0].sessionCount, 1)
    assert.equal(typeof inv.workspaces[0].sizeBytes, 'number')
    assert.ok(inv.workspaces[0].latestAt > 0)
    assert.equal(path.resolve(inv.workspaces[0].cwd).toLowerCase(), path.resolve(wsB).toLowerCase())

    assert.equal(inv.workspaces[1].count, 2)
    assert.equal(inv.workspaces[1].sessionCount, 2)
    assert.equal(typeof inv.workspaces[1].sizeBytes, 'number')
    assert.ok(inv.workspaces[1].latestAt > 0)
    assert.ok(inv.workspaces[0].latestAt >= inv.workspaces[1].latestAt, 'workspaces sorted by latestAt descending')

    assert.deepEqual(inv.sessions.map((item) => item.sessionId), [s3.id, s2.id, h.session.id], 'sessions sorted by latestAt descending')
    assert.equal(inv.sessions[0].count, 2)
    assert.equal(inv.sessions[0].previewText, 'latest in workspace B')
    assert.equal(path.resolve(inv.sessions[0].cwd).toLowerCase(), path.resolve(wsB).toLowerCase())

    assert.equal(inv.sessions[1].count, 1)
    assert.equal(inv.sessions[1].previewText, 'second session in wsA')

    assert.equal(inv.sessions[2].count, 1)
    assert.ok(inv.sessions[2].previewText.length <= 80, 'previewText truncated to at most 80 chars')
    assert.ok(inv.sessions[2].previewText.endsWith('…'), 'truncated previewText ends with ellipsis')
    assert.ok(inv.sessions[2].previewText.startsWith('fix the bug '), 'previewText collapses whitespace and trims')
    assert.doesNotMatch(inv.sessions[2].previewText, /[\r\n\t]|  /, 'previewText has no uncollapsed whitespace')

    // Clear one session inside wsA and verify inventory updates accurately.
    const clearedSession = await rollbackClear({ scope: 'session', sessionId: s2.id })
    assert.equal(clearedSession.removedCount, 1)
    assert.equal(clearedSession.storage.totalCount, 3)
    const afterSessionClear = await rollbackInventory()
    assert.equal(afterSessionClear.storage.totalCount, 3)
    assert.deepEqual(afterSessionClear.sessions.map((item) => item.sessionId), [s3.id, h.session.id])
    assert.equal(afterSessionClear.workspaces.length, 2)
    assert.equal(afterSessionClear.workspaces[1].count, 1)
    assert.equal(afterSessionClear.workspaces[1].sessionCount, 1)

    // Clear wsA by repo scope (using alternate case on Windows) and verify only wsB remains.
    const clearedRepo = await rollbackClear({ scope: 'repo', cwd: wsAAltCase })
    assert.equal(clearedRepo.removedCount, 1)
    assert.equal(clearedRepo.storage.totalCount, 2)
    const afterRepoClear = await rollbackInventory()
    assert.equal(afterRepoClear.storage.totalCount, 2)
    assert.equal(afterRepoClear.workspaces.length, 1)
    assert.equal(path.resolve(afterRepoClear.workspaces[0].cwd).toLowerCase(), path.resolve(wsB).toLowerCase())
    assert.equal(afterRepoClear.workspaces[0].count, 2)
    assert.equal(afterRepoClear.workspaces[0].sessionCount, 1)
    assert.deepEqual(afterRepoClear.sessions.map((item) => item.sessionId), [s3.id])
  } finally {
    h.cleanup()
    rmSync(wsB, { recursive: true, force: true })
  }
})
