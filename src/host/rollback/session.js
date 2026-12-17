/**
 * Rollback session integration: turn lifecycle listeners, conversation-surface
 * truncation markers and rewind-marker filtering on deriveMessages.
 */
import path from 'node:path'
import { PanelError, messageOf } from '../core.js'
import * as shadowGit from '../shadow-git.js'
import {
  VERSION, REWIND_PREFIX, activeTurns, enqueueSession, safeRefSegment, shadowAvailable, shadowRoot,
  isShadowRecord, saveRecord, sameWorkspaceRoot, scheduleRollbackGc,
} from './store.js'
import { captureWorkspace } from './capture.js'

/** Sessions whose deriveMessages already filters our rewind markers. */
const wrappedDerive = new WeakSet()
/** Host context bound by installRollback; rollback handlers resolve live sessions through it. */
let rollbackContext = null

function getRollbackContext() {
  return rollbackContext
}

function resolveCwd(ctx, session) {
  let cwd = session && session.header ? session.header.cwd : undefined
  try {
    const service = ctx.get('workingDirectory')
    const current = service && typeof service.get === 'function' ? service.get(session) : undefined
    if (typeof current === 'string' && current !== '') cwd = current
  } catch { /* optional service */ }
  return typeof cwd === 'string' && cwd.trim() !== '' ? path.resolve(cwd) : null
}

function isRootSession(session) {
  const header = session && session.header ? session.header : {}
  if (header.origin === 'subagent' || header.origin === 'side') return false
  if (Number(header.delegationDepth || 0) > 0) return false
  return true
}

function recordId(turn, createdAt) {
  return String(createdAt).padStart(13, '0') + '-t' + String(turn).padStart(4, '0')
}

function userTextOf(event) {
  const data = event && event.data ? event.data : {}
  const content = data.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block) continue
    if (typeof block === 'string') { parts.push(block); continue }
    if (block.type === 'text' || typeof block.text === 'string') parts.push(String(block.text === undefined || block.text === null ? '' : block.text))
  }
  return parts.join('').trim()
}

function isHumanPromptEvent(event) {
  if (!event || event.type !== 'user/message') return false
  if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return false
  const source = event.data && event.data.source ? event.data.source : {}
  if (source.kind !== undefined && source.kind !== 'user') return false
  return userTextOf(event) !== ''
}

function isBoardRewindMessage(message) {
  return message !== null && message !== undefined && typeof message.id === 'string' && message.id.startsWith(REWIND_PREFIX)
}

function wrapSessionDeriveMessages(session) {
  if (!session || typeof session.deriveMessages !== 'function' || wrappedDerive.has(session)) return
  const original = session.deriveMessages.bind(session)
  const wrapped = function deriveMessagesWithoutBoardRewinds() {
    const messages = original()
    if (!Array.isArray(messages)) return []
    return messages.filter((message) => !isBoardRewindMessage(message))
  }
  try {
    session.deriveMessages = wrapped
    wrappedDerive.add(session)
  } catch { /* frozen host object: nothing else we can do */ }
}

function serviceOf(ctx, name) {
  try {
    return ctx !== undefined && ctx !== null && typeof ctx.get === 'function' ? ctx.get(name) : undefined
  } catch { return undefined }
}

function resolveLiveSession(ctx, sessionId) {
  const sessions = serviceOf(ctx, 'sessions')
  if (!sessions || typeof sessions.get !== 'function') return { sessions: null, session: null }
  try { return { sessions, session: sessions.get(sessionId) || null } } catch { return { sessions, session: null } }
}

async function readSessionEvents(session) {
  try {
    if (session && typeof session.readEvents === 'function') {
      const events = await session.readEvents()
      if (Array.isArray(events)) return events
    }
  } catch { /* fall through */ }
  try {
    if (session && typeof session.snapshotEvents === 'function') {
      const events = session.snapshotEvents()
      if (Array.isArray(events)) return events
      if (events && typeof events[Symbol.iterator] === 'function') return [...events]
    }
  } catch { /* fall through */ }
  return []
}

function openTurnOf(events) {
  let open = null
  for (const event of events) {
    if (!event) continue
    if (event.type === 'turn/start') open = event.data && event.data.turn !== undefined ? event.data.turn : 0
    else if (event.type === 'turn/end') {
      if (open === null || event.data === undefined || event.data.turn === open) open = null
    }
  }
  return open
}

function invalidateDerivedCache(session) {
  if (!session) return
  try { session.derived = [] } catch { /* ignore */ }
  try { session.derivedNodes = 0 } catch { /* ignore */ }
  try { session.derivedGeneration = -1 } catch { /* ignore */ }
}

function resetRequestSeries(ctx, sessionId) {
  const agents = serviceOf(ctx, 'agents')
  let agent
  try {
    agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
    if (agent === undefined && agents && typeof agents.agent === 'function') agent = agents.agent(sessionId)
  } catch { agent = undefined }
  if (!agent) return
  try { agent.requestHeaderLogged = false } catch { /* ignore */ }
  try { agent.requestSurfaceGeneration = -1 } catch { /* ignore */ }
  try { agent.frozenMessages?.clear?.() } catch { /* ignore */ }
}

function findTargetMessageEvent(events, targetRecord) {
  const messageId = typeof targetRecord.messageId === 'string' && targetRecord.messageId !== '' ? targetRecord.messageId : null
  if (messageId !== null) {
    const byId = events.find((event) => event && event.type === 'user/message'
      && event.data && event.data.id === messageId)
    if (byId !== undefined) return byId
  }
  const seq = Number(targetRecord.messageSeq)
  if (Number.isSafeInteger(seq) && seq >= 0) {
    const bySeq = events.find((event) => event && Number(event.seq) === seq)
    if (bySeq !== undefined) return bySeq
  }
  const turn = Number(targetRecord.turn)
  if (Number.isSafeInteger(turn)) {
    let currentTurn = null
    for (const event of events) {
      if (!event) continue
      if (event.type === 'turn/start') currentTurn = event.data ? event.data.turn : null
      else if (event.type === 'turn/end' && currentTurn === turn) currentTurn = null
      else if (currentTurn === turn && isHumanPromptEvent(event)) return event
    }
  }
  return null
}

/**
 * Append a surface replacement marker that removes the target user message and
 * every later model-visible node from the session. The append-only log keeps
 * the original events; the durable marker persists the cut across reloads.
 */
async function truncateSessionAt(ctx, sessionId, targetRecord) {
  const { sessions, session } = resolveLiveSession(ctx, sessionId)
  if (session === null) throw new PanelError('session-unavailable', '无法截断对话：找不到当前会话', 409)
  const events = await readSessionEvents(session)
  if (openTurnOf(events) !== null) throw new PanelError('turn-in-progress', '当前回合仍在进行，无法回退', 409)
  const targetEvent = findTargetMessageEvent(events, targetRecord)
  if (targetEvent === null) throw new PanelError('session-truncate-failed', '目标用户消息不在当前会话记录中', 409)
  const nodes = session.surface && Array.isArray(session.surface.nodes)
    ? session.surface.nodes.map((seq) => Number(seq))
    : null
  if (nodes === null || nodes.length === 0) throw new PanelError('session-truncate-failed', '当前会话缺少消息表面，无法截断', 409)
  const targetSeq = Number(targetEvent.seq)
  const startIdx = nodes.indexOf(targetSeq)
  if (startIdx < 0) throw new PanelError('session-truncate-failed', '目标消息已不在当前对话表面上', 409)
  if (startIdx === 0) {
    const head = events.find((event) => event && Number(event.seq) === nodes[0])
    if (head && head.type === 'system/message') throw new PanelError('session-truncate-failed', '不能截断系统提示', 409)
  }
  const endSeq = nodes[nodes.length - 1]
  const shadowed = nodes.slice(startIdx)
  if (shadowed.length === 0) throw new PanelError('session-truncate-failed', '目标消息范围为空', 409)
  const markerId = REWIND_PREFIX + Date.now().toString(36) + '-' + shadowed.length
  const markerData = { id: markerId, role: 'user', content: [], source: { kind: 'user' } }
  let marker
  try {
    marker = session.append('user/message', markerData, {
      surfaceOp: { op: 'replace', startSeq: targetSeq, endSeq: endSeq },
      sourceEventSeqs: shadowed,
    })
  } catch (error) {
    throw new PanelError('session-truncate-failed', '截断会话失败：' + messageOf(error), 409)
  }
  const afterNodes = session.surface && Array.isArray(session.surface.nodes)
    ? session.surface.nodes.map((seq) => Number(seq))
    : null
  if (afterNodes !== null && afterNodes.includes(targetSeq)) {
    throw new PanelError('session-truncate-failed', '截断后目标消息仍在会话表面上', 409)
  }
  wrapSessionDeriveMessages(session)
  invalidateDerivedCache(session)
  resetRequestSeries(ctx, sessionId)
  if (sessions && typeof sessions.flush === 'function') {
    try { await sessions.flush(session) } catch { /* next durable checkpoint retries buffered events */ }
  }
  return {
    markerId,
    markerSeq: marker && Number.isFinite(Number(marker.seq)) ? Number(marker.seq) : null,
    startSeq: targetSeq,
    endSeq,
    shadowedCount: shadowed.length,
  }
}

function attachPromptToSlot(sessionId, event) {
  const slot = activeTurns.get(sessionId)
  if (slot === undefined || slot.closed || slot.messageId !== null) return
  const messageId = event.data && typeof event.data.id === 'string' && event.data.id !== '' ? event.data.id : null
  if (messageId === null) return
  slot.messageId = messageId
  slot.messageText = userTextOf(event)
  slot.messageSeq = Number.isFinite(Number(event.seq)) ? Number(event.seq) : null
  if (slot.record !== null) {
    slot.record.messageId = slot.messageId
    slot.record.messageText = slot.messageText
    slot.record.messageSeq = slot.messageSeq
    enqueueSession(sessionId, async () => {
      try { await saveRecord(slot.record) } catch { /* final turn/end save retries */ }
    })
  }
}

/** Subscribe to root-session turns; baseline finishes before any tool of that turn runs. */
function installRollback(ctx) {
  if (typeof ctx.on !== 'function') return () => {}
  rollbackContext = ctx
  const wrapExisting = () => {
    const sessions = serviceOf(ctx, 'sessions')
    if (!sessions || typeof sessions.list !== 'function') return
    try {
      for (const session of sessions.list()) wrapSessionDeriveMessages(session)
    } catch { /* optional service */ }
  }
  wrapExisting()
  const startupGcTimer = setTimeout(() => { scheduleRollbackGc() }, 1500)
  if (typeof startupGcTimer.unref === 'function') startupGcTimer.unref()
  const offCreated = ctx.on('session/created', (session) => { wrapSessionDeriveMessages(session) })
  const offEvent = ctx.on('session/event', (session, event) => {
    if (!session || !event || !isRootSession(session)) return
    // Also wrap resumed/lazily loaded sessions that never fired session/created.
    wrapSessionDeriveMessages(session)
    const sessionId = String(session.id)
    if (event.type === 'user/message') {
      if (isHumanPromptEvent(event)) attachPromptToSlot(sessionId, event)
      return
    }
    if (event.type === 'turn/start') {
      const turn = event.data && event.data.turn
      const cwd = resolveCwd(ctx, session)
      if (cwd === null || !Number.isFinite(Number(turn))) return
      const slot = {
        turn: Number(turn), cwd, promise: null, closePromise: null, record: null, error: null, closed: false,
        messageId: null, messageText: '', messageSeq: null,
      }
      activeTurns.set(sessionId, slot)
      const createdAt = Date.now()
      slot.promise = enqueueSession(sessionId, async () => {
        try {
          const checkpointId = recordId(slot.turn, createdAt)
          let record = null
          if (await shadowAvailable()) {
            const beforeRef = 'refs/dsh-checkpoints/' + safeRefSegment(sessionId) + '/' + checkpointId + '-before'
            const afterRef = 'refs/dsh-checkpoints/' + safeRefSegment(sessionId) + '/' + checkpointId + '-after'
            try {
              const before = await shadowGit.captureSnapshot(shadowRoot(), cwd, beforeRef, 'dsh checkpoint ' + checkpointId + ' before')
              record = {
                version: VERSION, id: checkpointId, sessionId, turn: slot.turn, cwd,
                messageId: slot.messageId, messageText: slot.messageText, messageSeq: slot.messageSeq,
                createdAt, baselineAt: Date.now(), closedAt: null, reason: null,
                engine: 'shadow-git', beforeRef, afterRef,
                beforeCommit: before && before.commit ? before.commit : null,
                beforeTree: before && before.tree ? before.tree : null,
                afterCommit: null, afterTree: null, changedCount: 0,
                before: null, after: null, restoredAt: null, undoneAt: null, rewoundAt: null, rewindId: null, error: null,
              }
              if (record.beforeCommit === null) {
                // Incomplete snapshot result: release any ref and fall back below.
                try { await shadowGit.deleteRef(shadowRoot(), cwd, beforeRef) } catch { /* best effort */ }
                record = null
              }
            } catch {
              record = null
              try { await shadowGit.deleteRef(shadowRoot(), cwd, beforeRef) } catch { /* best effort */ }
            }
          }
          if (record === null) {
            // Legacy file-blobs engine, also the graceful degradation target when Shadow Git fails.
            const before = await captureWorkspace(cwd)
            record = {
              version: VERSION, id: checkpointId, sessionId, turn: slot.turn, cwd,
              messageId: slot.messageId, messageText: slot.messageText, messageSeq: slot.messageSeq,
              createdAt, baselineAt: Date.now(), closedAt: null, reason: null,
              engine: 'file-blobs',
              before, after: null, restoredAt: null, undoneAt: null, rewoundAt: null, rewindId: null, error: null,
            }
          }
          await saveRecord(record)
          slot.record = record
          return record
        } catch (error) {
          slot.error = messageOf(error)
          throw error
        }
      })
      slot.promise.catch(() => {})
      return
    }
    if (event.type === 'turn/end') {
      const slot = activeTurns.get(sessionId)
      const turn = event.data && event.data.turn
      if (!slot || slot.turn !== Number(turn) || slot.closed) return
      slot.closed = true
      slot.closePromise = enqueueSession(sessionId, async () => {
        let record
        try { record = await slot.promise } catch { return null }
        if (!record) return null
        try {
          const reason = event.data && event.data.reason ? event.data.reason.kind || null : null
          if (isShadowRecord(record)) {
            try {
              const after = await shadowGit.captureSnapshot(shadowRoot(), slot.cwd, record.afterRef, 'dsh checkpoint ' + record.id + ' after')
              if (!after || typeof after.commit !== 'string' || after.commit === '') throw new Error('shadow git returned no commit')
              const diffs = await shadowGit.diffCommits(shadowRoot(), slot.cwd, record.beforeCommit, after.commit)
              record.afterCommit = after.commit
              record.afterTree = after.tree ? after.tree : null
              record.changedCount = Array.isArray(diffs) ? diffs.length : 0
              record.closedAt = Date.now()
              record.reason = reason
              record.error = null
              await saveRecord(record)
              return record
            } catch (error) {
              // Graceful degradation: never throw into the conversation; keep the manifest closed-less with the error recorded.
              record.error = 'after snapshot: ' + messageOf(error)
              record.closedAt = null
              await saveRecord(record).catch(() => {})
              return null
            }
          }
          const after = await captureWorkspace(slot.cwd)
          record.after = after
          record.closedAt = Date.now()
          record.reason = reason
          await saveRecord(record)
          return record
        } catch (error) {
          record.error = 'after snapshot: ' + messageOf(error)
          await saveRecord(record).catch(() => {})
          return null
        } finally {
          if (activeTurns.get(sessionId) === slot) activeTurns.delete(sessionId)
        }
      })
      slot.closePromise.catch(() => {})
    }
  })
  const offTools = ctx.on('tools/pre-execute', async (exec, next) => {
    const sessionId = exec && exec.agent && exec.agent.id ? String(exec.agent.id) : ''
    const slot = activeTurns.get(sessionId)
    if (slot !== undefined && !slot.closed && slot.promise !== null) {
      try { await slot.promise } catch { /* a failed baseline records no checkpoint; do not block tools */ }
    } else {
      // Subagent / side tools sharing a root workspace must also wait for its baseline.
      const execCwd = (exec && typeof exec.cwd === 'string' && exec.cwd !== '')
        ? exec.cwd
        : (exec && exec.session ? resolveCwd(ctx, exec.session) : null)
      for (const candidate of activeTurns.values()) {
        if (candidate.closed || candidate.promise === null) continue
        if (execCwd === null || sameWorkspaceRoot(candidate.cwd, execCwd)) {
          try { await candidate.promise } catch { /* do not block tools */ }
        }
      }
    }
    return next()
  })
  return () => {
    clearTimeout(startupGcTimer)
    if (rollbackContext === ctx) rollbackContext = null
    try { offCreated() } catch { /* ignore */ }
    try { offEvent() } catch { /* ignore */ }
    try { offTools() } catch { /* ignore */ }
  }
}

export { installRollback, wrapSessionDeriveMessages, truncateSessionAt, getRollbackContext }
