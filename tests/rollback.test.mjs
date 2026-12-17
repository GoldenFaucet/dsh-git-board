/**
 * Precise undo-to-point tests: durable workspace checkpoints, multi-turn
 * restore, overwrite protection, session surface truncation and failure undo.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  installRollback, rollbackStatus, rollbackToPoint, rollbackRestore, resetRollbackMemory,
  collectRollbackGarbage,
  rollbackTurnFiles, rollbackTurnDiff,
} from '../src/host/rollback.js'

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
  const sessions = {
    get(id) { return id === session.id ? session : undefined },
    list() { return [session] },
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
    async runTurn(turn, { messageId, text, mutate }) {
      h.turnStart(turn)
      await h.beforeTool()
      h.userMessage(messageId, text)
      if (mutate !== undefined) mutate()
      h.turnEnd(turn)
      await rollbackStatus({ sessionId: session.id })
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
