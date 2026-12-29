// dsh-session-notes - host half: note JSON storage + same-origin API (/session-notes/api/*)
//                              + task scheduler (dueAt sweep) + note-to-new-session spawn
//                              + source session delete/archive detection.
//
// Design doc: docs/design-working-loop.md (finalized 2026-09-09).
//
// Resident form (profile plugin) uses Node built-in APIs directly: the web shell composition does not provide fs/shell
// services (those live in the agent session realm); this plugin is in the product trust realm, like dsh-grok-media
// and other resident plugins, outside the file sandbox fence.
//
// Storage: ~/.dsh/storages/session-notes/notes.json (temp+rename atomic write, write queue
// isolates failures).
// API (write operations use the same-origin gate):
//   GET  /list                                  -> {ok, notes}
//   POST /add    {sessionId, workspacePath, ...}  -> {ok, note} (with three-layer capture+origin)
//   POST /update {id, note?, kind?, next?...}     -> {ok, note}
//   POST /delete {id}                           -> {ok}
//   POST /status-set {workspacePath, text}      -> {ok, note} (create or replace status note)
//   POST /spawn  {id}                           -> {ok, sessionId} (manual new session)
//   POST /ack    {id, action}                   -> {ok, note?}
//   POST /diag   {key, ...}                       -> {ok} (diagnostic to dsh-web.log)

import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const inject = ['webServer', 'sessionController', 'workspaceRegistry', 'sessions']

const ROOT = '/session-notes/api'

// ---- Schedule constants (design doc sections 3.3/4) ----
const SWEEP_INTERVAL_MS = 60_000          // dueAt sweep interval
const DETECT_INTERVAL_MS = 180_000        // source session liveness detection interval
const OPENING_HARD_CAP = 8000             // opening message hard cap (chars)
const DIGEST_WINDOW_MS = 30 * 60_000      // digest window: 30 minutes before creation
const DIGEST_MAX_ENTRIES = 6
const DIGEST_ENTRY_CHARS = 600
const DIGEST_BUDGET = 3000
const EXCERPT_CONTAINING_CHARS = 2000
const EXCERPT_INTENT_CHARS = 500
const NOTE_MAX = 4000
const QUOTE_MAX = 2000
const TITLE_MAX = 200

const errText = (e) => String((e && e.message) || e)
const nowIso = () => new Date().toISOString()
const clampStr = (v, n) => String(v ?? '').slice(0, n)
// From dsh 0.1.5, sessionController prompt/page services throw if aborted at the start
// (bare call, no ?.), so host calls must pass the second arg; this plugin has no cancel semantics, so pass a fresh signal that never aborts.
const freshSignal = () => new AbortController().signal

const read = (req) => new Promise((resolve) => {
  const chunks = []
  req.on('data', (x) => chunks.push(x))
  req.on('end', () => {
    try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')) } catch { resolve(null) }
  })
})

const send = (res, status, value) => {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

/** Same-origin gate: reject browser cross-origin requests; non-browser clients are guarded by deployment. */
const sameOrigin = (req) => {
  const sfs = req.headers['sec-fetch-site']
  if (sfs !== undefined) return sfs === 'same-origin' || sfs === 'none'
  const origin = req.headers.origin
  if (origin === undefined) return true
  try {
    const o = new URL(origin)
    return o.host === req.headers.host
  } catch {
    return false
  }
}

/** Extract plain text from one message object (dsh-llm Message). */
const messageText = (data) => {
  const content = data && Array.isArray(data.content) ? data.content : []
  let out = ''
  for (const part of content) {
    if (part && part.type === 'text' && typeof part.text === 'string') {
      if (out) out += '\n'
      out += part.text
    }
  }
  return out.trim()
}

export function apply(ctx) {
  const dshHome = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  const file = join(dshHome, 'storages', 'session-notes', 'notes.json')
  console.log('session-notes store at', file)

  const sessionController = () => ctx.get('sessionController')
  const workspaceRegistry = () => ctx.get('workspaceRegistry')
  const sessionsService = () => ctx.get('sessions')

  // ---------- draft finalize helpers ----------
  // The host Session object has no rename(); titles go through sessionTitle.
  function renameLiveSession(sessionId, title) {
    try {
      const session = sessionsService()?.get(sessionId)
      if (!session) return false
      const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
      const already = events.some((ev) => ev && ev.type === 'session/title' && ev.data
        && ev.data.source && ev.data.source.kind === 'user' && ev.data.title === title)
      if (already) return true
      const titles = ctx.get('sessionTitle')
      if (!titles || typeof titles.rename !== 'function') return false
      titles.rename(session, title)
      return true
    } catch (e) { console.warn('session-notes rename failed:', errText(e)); return false }
  }

  // Saving a draft counts as the first turn: append a cancelled turn (no model
  // call) so sessionListMetadata.blank flips to false. The session then lists
  // like other conversations and its header chrome (with the Notes button)
  // shows. Skipped when the session already has a turn.
  function appendDraftTurn(sessionId) {
    try {
      const session = sessionsService()?.get(sessionId)
      if (!session || typeof session.append !== 'function') return false
      const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
      if (events.some((ev) => ev && ev.type === 'turn/start')) return true
      let lastTurn = 0
      for (const ev of events) {
        if (!ev || !ev.data) continue
        if ((ev.type === 'turn/start' || ev.type === 'turn/end') && typeof ev.data.turn === 'number' && ev.data.turn > lastTurn) lastTurn = ev.data.turn
      }
      const turn = lastTurn + 1
      session.append('turn/start', { turn })
      session.append('turn/end', { turn, reason: { kind: 'aborted', reason: { kind: 'user' } } })
      return true
    } catch (e) { console.warn('session-notes draft turn failed:', errText(e)); return false }
  }

  // Put the draft's session under the workspace it was made from.
  async function attachDraftWorkspace(sessionId, workspacePath) {
    try {
      const registry = workspaceRegistry()
      if (!registry || !workspacePath) return ''
      let ws = null
      if (typeof registry.resolveByPath === 'function') ws = await registry.resolveByPath(workspacePath)
      if (!ws) return ''
      const wsId = ws.id || ws.workspaceId || ''
      if (Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId)) return wsId
      if (typeof ws.attachSession === 'function') await ws.attachSession(sessionId)
      return wsId
    } catch (e) { console.warn('session-notes draft workspace attach failed:', errText(e)); return '' }
  }

  let cache = null
  let queue = Promise.resolve()
  /** Source session cwd cache (maintained by detection polling; fallback cwd for global-note spawn). */
  let sessionCwds = new Map()

  async function readAll() {
    if (cache !== null) return cache
    let text = ''
    try { text = await readFile(file, 'utf8') } catch (e) {
      if (e && e.code !== 'ENOENT') console.error('session-notes read failed:', errText(e))
    }
    let arr = []
    try {
      const parsed = JSON.parse(text)
      if (Array.isArray(parsed)) {
        arr = parsed.filter((x) => x && typeof x === 'object' && typeof x.id === 'string')
      }
    } catch { arr = [] }
    if (text) console.log('session-notes loaded', arr.length, 'notes')
    cache = arr
    return arr
  }

  /** temp+rename atomic write; failure affects only that call, and the queue keeps no rejection. */
  function persist() {
    const attempt = queue.then(async () => {
      await mkdir(join(dshHome, 'storages', 'session-notes'), { recursive: true })
      const tmp = file + '.' + Date.now().toString(36) + '.tmp'
      await writeFile(tmp, JSON.stringify(cache, null, 2), 'utf8')
      await rename(tmp, file)
    })
    queue = attempt.catch(() => {})
    return attempt
  }

  const findNote = (id) => cache.find((n) => n.id === id)

  // ---------- Three-layer capture: read the source session tail at creation (section 3.1) ----------
  /** page() reads the latest session events (cold-readable; returns [] on failure). */
  async function readTailEvents(sessionId, maxMessages) {
    const sc = sessionController()
    if (!sc || !sessionId) return []
    try {
      const page = await sc.page({
        address: { kind: 'session', sessionId },
        throughSeq: -1,
        maxMessages,
      }, freshSignal())
      const records = page && Array.isArray(page.records) ? page.records : []
      return records
        .map((r) => r && r.event)
        .filter((e) => e && typeof e.seq === 'number')
        .sort((a, b) => a.seq - b.seq)
    } catch (e) {
      console.warn('session-notes page failed for', sessionId, errText(e))
      return []
    }
  }

  /**
   * Last two layers of three-layer capture: the latest assistant message <= now (containing) and the latest
   * real human user message (intent). quote (the first layer) comes from the client selection.
   */
  async function captureExcerpt(sessionId) {
    const events = await readTailEvents(sessionId, 24)
    let containing = ''
    let intent = ''
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      if (ev.time && Date.now() - ev.time > 24 * 3600_000) break // only look at the last day
      const data = ev.data
      if (!data || !Array.isArray(data.content)) continue
      if (!containing && ev.type === 'assistant/message') {
        containing = clampStr(messageText(data), EXCERPT_CONTAINING_CHARS)
      } else if (!intent && ev.type === 'user/message' && data.source && data.source.kind === 'user') {
        intent = clampStr(messageText(data), EXCERPT_INTENT_CHARS)
      }
      if (containing && intent) break
    }
    return { containing, intent }
  }

  /** Capture the current session's agent preset at creation (best-effort; cold sessions may fail). */
  function capturePreset(sessionId) {
    try {
      const session = ctx.get('sessions')?.get(sessionId)
      if (!session) return ''
      const preset = ctx.get('sessionProjections')?.stateOf(session, 'agentPreset')
      return typeof preset === 'string' ? preset : ''
    } catch { return '' }
  }

  // ---------- Digest window: mechanical capture at spawn (section 3.2) ----------
  async function buildDigest(note) {
    const originId = note.origin && note.origin.sessionId
    if (!originId) return ''
    const anchorMs = Date.parse((note.origin && note.origin.createdAt) || note.createdAt || '')
    if (!Number.isFinite(anchorMs)) return ''
    const events = await readTailEvents(originId, 40)
    const picked = []
    for (let i = events.length - 1; i >= 0 && picked.length < DIGEST_MAX_ENTRIES; i--) {
      const ev = events[i]
      if (ev.time == null || ev.time > anchorMs || ev.time < anchorMs - DIGEST_WINDOW_MS) continue
      const data = ev.data
      if (!data || !Array.isArray(data.content)) continue
      let role = null
      if (ev.type === 'assistant/message') role = 'assistant'
      else if (ev.type === 'user/message' && data.source && data.source.kind === 'user') role = 'user'
      if (!role) continue
      const text = clampStr(messageText(data), DIGEST_ENTRY_CHARS)
      if (!text) continue
      picked.push('[' + role + '] ' + text)
    }
    if (picked.length === 0) return ''
    picked.reverse() // chronological order
    // Total budget: drop from the oldest entries (design doc trim ladder).
    let total = picked.reduce((s, x) => s + x.length, 0)
    while (picked.length > 1 && total > DIGEST_BUDGET) {
      total -= picked[0].length
      picked.shift()
    }
    return picked.join('\n\n').slice(0, DIGEST_BUDGET)
  }

  // ---------- Opening message assembly (section 3.3, 8K trim ladder) ----------
  function buildOpening(note, digest, statusText) {
    // Never-cut area: task header + task fields + three source-context layers (those present).
    const neverCut = []
    neverCut.push('[Note task] ' + (note.note || '(empty)'))

    let task = '## Task\n'
    task += '- Next step: ' + (note.next || '(not set)')
    task += '\n- Done when: ' + (note.doneWhen || '(not set; judge yourself and explain when done)')
    neverCut.push(task)

    const ctx1 = ['## Source context (from the session highlight)']
    if (note.quote) ctx1.push('> Highlighted text:\n> ' + clampStr(note.quote, QUOTE_MAX).split('\n').join('\n> '))
    const ex = note.excerpt || {}
    if (ex.containing) ctx1.push('> Message containing the highlight (excerpt):\n> ' + clampStr(ex.containing, 2000).split('\n').join('\n> '))
    if (ex.intent) ctx1.push('> The question at the time:\n> ' + clampStr(ex.intent, EXCERPT_INTENT_CHARS).split('\n').join('\n> '))
    if (ctx1.length > 1) neverCut.push(ctx1.join('\n'))

    // Cuttable area: trim digest first, then status (design doc trim ladder).
    const tail = []
    if (digest) tail.push('## Source session tail (30 minutes before the note was created, excerpt)\n' + digest)
    if (statusText) tail.push('## Current workspace status\n' + statusText)

    let opening = '## Starting instructions\n'
      + 'You are a task session (possibly unattended); this is all your background. First: restate the task,'
      + 'done condition, and known conclusions in your own words, then start working. If the source session cannot be read and the background above is insufficient to act safely:'
      + 'stop, clearly list what information you lack, and wait for the user instead of guessing.'
      + (note.origin && note.origin.sessionId
        ? 'If you need more context, try reading source session ' + note.origin.sessionId + '.'
        : '')

    let budget = OPENING_HARD_CAP - neverCut.join('\n\n').length - opening.length - 16
    const kept = []
    for (let i = 0; i < tail.length; i++) {
      if (budget <= 200) break
      const s = tail[i]
      kept.push(s.length > budget ? s.slice(0, budget) : s)
      budget -= s.length + 2
    }
    const full = [...neverCut, ...kept].join('\n\n') + '\n\n' + opening
    return full.length > OPENING_HARD_CAP ? full.slice(0, OPENING_HARD_CAP) : full
  }

  /** Current workspace status note text (opening message section Current workspace status). */
  const statusTextFor = (workspacePath) => {
    if (!workspacePath) return ''
    const st = cache.find((n) => n.kind === 'status' && n.workspacePath === workspacePath)
    return st ? st.note : ''
  }

  // ---------- spawn: note -> new session (section 2.1) ----------
  const spawnNote = async (id, opts) => {
    const auto = !!(opts && opts.auto)
    const noteOnly = !!(opts && opts.noteOnly)
    const draftTitle = clampStr(opts && opts.title, TITLE_MAX).trim()
    const note0 = findNote(id)
    if (!note0) throw new Error('note not found')
    if (note0.kind !== 'task') throw new Error('not a task note')
    if (!Array.isArray(note0.spawnLog)) note0.spawnLog = [] // legacy data guard
    const note = note0

    // First of three stages: persist intent state (auto path; manual path only needs caller to clear schedule first).
    if (auto) {
      note.firedAt = nowIso()
      note.fireState = 'creating'
      await persist()
    }

    try {
      // Locate: workspacePath -> source session cwd -> deployment default.
      let cwd = note.workspacePath || ''
      if (!cwd && note.origin && note.origin.sessionId) cwd = sessionCwds.get(note.origin.sessionId) || ''
      let workspaceId
      if (cwd) {
        try {
          const ws = await workspaceRegistry()?.resolveByPath(cwd)
          if (ws && ws.id) workspaceId = ws.id
        } catch (e) { console.warn('session-notes resolveByPath failed:', errText(e)) }
      }
      const digest = await buildDigest(note).catch(() => '')
      const opening = buildOpening(note, digest, statusTextFor(note.workspacePath))

      const sc = sessionController()
      if (!sc) throw new Error('sessionController unavailable')
      const created = await sc.create({
        ...(workspaceId ? { workspaceId } : (cwd ? { cwd } : {})),
        ...(note.preset ? { agentPreset: note.preset } : {}),
      })
      const sessionId = created && created.sessionId
      if (!sessionId) throw new Error('create returned no sessionId')

      if (noteOnly && draftTitle) {
        // The draft is prepared in the composer by the browser; the title is
        // persisted here as user-owned metadata, without starting inference.
        if (!renameLiveSession(sessionId, draftTitle)) throw new Error('session rename failed')
        appendDraftTurn(sessionId)
        const draftSession = sessionsService()?.get(sessionId)
        if (draftSession) await sessionsService()?.flush(draftSession)
      } else if (noteOnly) {
        // Note-only mode without a title: keep the opening as a human-visible
        // message without starting inference, so no model request runs until
        // someone prompts. The cancelled turn makes the session list like a
        // conversation (non-blank) without running the model.
        const session = ctx.get('sessions')?.get(sessionId)
        if (!session) throw new Error('created session unavailable')
        session.append('user/message', {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: opening }],
          source: { kind: 'user' },
        }, { surfaceOp: 'append' })
        appendDraftTurn(sessionId)
        await ctx.get('sessions')?.flush(session)
      } else {
        await sc.prompt({
          requestId: 'snote-' + note.id + '-' + (note.firedAt || 'manual') + '-' + note.spawnLog.length,
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: opening }],
        }, freshSignal())
      }

      if (!note.spawnLog) note.spawnLog = []
      note.spawnLog.push({ sessionId, at: nowIso(), auto, noteOnly })
      note.fireState = 'fired'
      note.notifyDismissed = false
      if (!auto) {
        // Manual spawn = user already acted: clear schedule so auto does not duplicate the session later.
        note.dueAt = ''
        note.dueAction = 'auto'
        note.downgraded = false
      }
      await persist()
      return sessionId
    } catch (e) {
      if (auto) {
        note.fireState = 'failed'
        await persist().catch(() => {})
      }
      throw e
    }
  }

  // ---------- Scheduler (section 4) ----------
  let sweepBusy = false
  async function sweep() {
    if (sweepBusy) return
    sweepBusy = true
    try {
      const notes = await readAll()
      const now = Date.now()
      for (const note of notes) {
        if (note.kind !== 'task' || note.done || !note.dueAt || note.firedAt) continue
        if (Date.parse(note.dueAt) > now) continue
        const isAuto = note.dueAction !== 'notify' && !note.downgraded
        if (!isAuto) {
          // notify (or downgraded): only latch firedAt; the panel badge waits for the user.
          note.firedAt = nowIso()
          await persist()
          continue
        }
        try {
          const sid = await spawnNote(note.id, { auto: true, noteOnly: note.noteOnly === true })
          console.log('session-notes auto-spawned', note.id, '->', sid)
        } catch (e) {
          console.error('session-notes auto-spawn failed for', note.id, errText(e))
        }
      }
    } finally { sweepBusy = false }
  }

  /** Crash recovery: leftover 'creating' with no spawnLog -> mark failed (miss rather than duplicate, section 2.1). */
  async function recoverInflight() {
    const notes = await readAll()
    let dirty = false
    for (const note of notes) {
      if (note.fireState === 'creating') {
        const stamped = (note.spawnLog || []).some((x) => x.at === note.firedAt)
        if (!stamped) { note.fireState = 'failed'; dirty = true }
        else { note.fireState = 'fired'; dirty = true }
      }
    }
    if (dirty) await persist()
  }

  // ---------- Source session detection (section 5 T1) ----------
  let detectBusy = false
  async function detect() {
    if (detectBusy) return
    detectBusy = true
    try {
      const sc = sessionController()
      if (!sc) return
      const list = await sc.list()
      const items = list && Array.isArray(list.items) ? list.items : []
      const liveIds = new Set()
      const cwds = new Map()
      for (const it of items) {
        if (!it || !it.sessionId) continue
        liveIds.add(it.sessionId)
        if (typeof it.cwd === 'string' && it.cwd) cwds.set(it.sessionId, it.cwd)
      }
      sessionCwds = cwds
      let archivedIds = []
      try {
        const ids = workspaceRegistry()?.archivedSessionIds
        if (Array.isArray(ids)) archivedIds = ids
      } catch { /* registry absent */ }
      const notes = await readAll()
      let dirty = false
      for (const note of notes) {
        const originId = note.origin && note.origin.sessionId
        if (!originId) continue
        if (!liveIds.has(originId)) {
          if (!note.originLost) {
            note.originLost = nowIso()
            // T1 downgrade: untriggered auto tasks become notify; the panel shows a decision card.
            if (note.kind === 'task' && note.dueAt && !note.firedAt && note.dueAction !== 'notify') {
              note.downgraded = true
            }
            dirty = true
            console.log('session-notes origin lost:', originId, 'note', note.id)
          }
        } else {
          const archived = archivedIds.includes(originId)
          if (!!note.originArchived !== archived) { note.originArchived = archived; dirty = true }
        }
      }
      if (dirty) await persist()
    } catch (e) {
      console.warn('session-notes detect failed:', errText(e))
    } finally { detectBusy = false }
  }

  const route = {
    kind: 'prefix',
    path: ROOT,
    handler: async (req, res) => {
      const u = new URL(req.url, 'http://x')
      const p = u.pathname.slice(ROOT.length)

      if (p === '/list' && req.method === 'GET') {
        try { return send(res, 200, { ok: true, notes: await readAll() }) }
        catch (e) { return send(res, 500, { ok: false, error: errText(e) }) }
      }

      if (req.method === 'POST') {
        if (!sameOrigin(req)) return send(res, 403, { ok: false, error: 'cross-origin request rejected' })
        const body = await read(req)
        if (!body || typeof body !== 'object') return send(res, 400, { ok: false, error: 'Request body must be a JSON object' })
        try {
          if (p === '/diag') {
            console.log('session-notes diag:', JSON.stringify(body))
            return send(res, 200, { ok: true })
          }
          if (p === '/add') {
            const notes = await readAll()
            const now = nowIso()
            const originSessionId = String(body.sessionId || '')
            const kind = ['note', 'status', 'task'].includes(body.kind) ? body.kind : 'note'
            const note = {
              id: 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
              sessionId: String(body.sessionId || ''),
              workspacePath: String(body.workspacePath || ''),
              workspaceTitle: String(body.workspaceTitle || ''),
              quote: clampStr(body.quote, QUOTE_MAX),
              note: clampStr(body.note, NOTE_MAX),
              kind,
              origin: { sessionId: originSessionId, createdAt: now },
              createdAt: now,
              updatedAt: now,
            }
        if (kind === 'task') {
          note.next = clampStr(body.next, 1000)
          note.doneWhen = clampStr(body.doneWhen, 1000)
          note.done = false
          note.dueAt = validIso(body.dueAt) || ''
          note.dueAction = body.dueAction === 'notify' ? 'notify' : 'auto'
          note.preset = clampStr(body.preset, 200)
          note.noteOnly = body.noteOnly === true
          note.spawnLog = []
        }
            // Three-layer capture + preset capture (best-effort; failure does not block saving).
            try {
              if (originSessionId) {
                note.excerpt = await captureExcerpt(originSessionId)
                if (kind === 'task' && !note.preset) note.preset = capturePreset(originSessionId)
              }
            } catch (e) { console.warn('session-notes excerpt capture failed:', errText(e)) }
            if (kind === 'status' && note.workspacePath) {
              // Status note is the only active one: remove old status notes for the same workspace.
              for (let i = notes.length - 1; i >= 0; i--) {
                if (notes[i].kind === 'status' && notes[i].workspacePath === note.workspacePath) notes.splice(i, 1)
              }
            }
            notes.push(note)
            await persist()
            return send(res, 200, { ok: true, note })
          }
          if (p === '/update') {
            if (typeof body.id !== 'string') return send(res, 400, { ok: false, error: 'bad args' })
            const notes = await readAll()
            const target = notes.find((n) => n.id === body.id)
            if (!target) return send(res, 404, { ok: false, error: 'note not found' })
            if (typeof body.note === 'string') target.note = clampStr(body.note, NOTE_MAX)
            if (['note', 'status', 'task'].includes(body.kind)) {
              const prevKind = target.kind || 'note'
              target.kind = body.kind
              if (body.kind === 'task' && prevKind !== 'task') {
                if (!Array.isArray(target.spawnLog)) target.spawnLog = []
                if (typeof target.done !== 'boolean') target.done = false
                if (!target.dueAction) target.dueAction = 'auto'
                if (!target.origin) target.origin = { sessionId: target.sessionId || '', createdAt: target.createdAt }
              }
            }
            if (target.kind === 'task') {
              if (typeof body.next === 'string') target.next = clampStr(body.next, 1000)
              if (typeof body.doneWhen === 'string') target.doneWhen = clampStr(body.doneWhen, 1000)
              if (typeof body.done === 'boolean') {
                target.done = body.done
                // Checking done also clears badge semantics: the scheduler never triggers done tasks anyway.
                if (body.done) target.notifyDismissed = false
              }
              if (body.dueAt === null || body.dueAt === '') { target.dueAt = '' }
              else if (validIso(body.dueAt)) {
                target.dueAt = body.dueAt
                target.firedAt = ''      // new schedule resets the latch
                target.notifyDismissed = false
                target.fireState = ''
              }
              if (body.dueAction === 'auto' || body.dueAction === 'notify') {
                target.dueAction = body.dueAction
                if (body.dueAction === 'auto') target.downgraded = false
              }
              if (typeof body.preset === 'string') target.preset = clampStr(body.preset, 200)
              if (typeof body.noteOnly === 'boolean') target.noteOnly = body.noteOnly
              if (!target.preset && target.origin && target.origin.sessionId) {
                target.preset = capturePreset(target.origin.sessionId)
              }
            }
            target.updatedAt = nowIso()
            await persist()
            return send(res, 200, { ok: true, note: target })
          }
          if (p === '/status-set') {
            const workspacePath = String(body.workspacePath || '')
            if (!workspacePath) return send(res, 400, { ok: false, error: 'workspacePath required' })
            const notes = await readAll()
            let target = notes.find((n) => n.kind === 'status' && n.workspacePath === workspacePath)
            const now = nowIso()
            if (!target) {
              target = {
                id: 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
                sessionId: '',
                workspacePath,
                workspaceTitle: String(body.workspaceTitle || ''),
                quote: '',
                note: '',
                kind: 'status',
                origin: { sessionId: String(body.sessionId || ''), createdAt: now },
                createdAt: now,
                updatedAt: now,
              }
              notes.push(target)
            }
            target.note = clampStr(body.text, NOTE_MAX)
            target.updatedAt = now
            await persist()
            return send(res, 200, { ok: true, note: target })
          }
          if (p === '/spawn') {
            if (typeof body.id !== 'string') return send(res, 400, { ok: false, error: 'bad args' })
            const sessionId = await spawnNote(body.id, { auto: false, noteOnly: body.noteOnly === true, title: body.title })
            return send(res, 200, { ok: true, sessionId })
          }
          if (p === '/draft-finalize') {
            if (typeof body.sessionId !== 'string' || !body.sessionId) return send(res, 400, { ok: false, error: 'bad args' })
            const sessionId = body.sessionId
            const workspaceId = await attachDraftWorkspace(sessionId, typeof body.workspacePath === 'string' ? body.workspacePath : '')
            const title = typeof body.title === 'string' ? body.title.trim() : ''
            const renamed = title ? renameLiveSession(sessionId, title) : false
            const turned = appendDraftTurn(sessionId)
            try { await sessionsService()?.flush(sessionsService()?.get(sessionId)) } catch (e) {}
            return send(res, 200, { ok: true, sessionId, workspaceId, renamed, turned })
          }
          if (p === '/ack') {
            if (typeof body.id !== 'string' || typeof body.action !== 'string') return send(res, 400, { ok: false, error: 'bad args' })
            const notes = await readAll()
            const target = notes.find((n) => n.id === body.id)
            if (!target) return send(res, 404, { ok: false, error: 'note not found' })
            if (body.action === 'dismiss') {
              target.notifyDismissed = true
            } else if (body.action === 'restore-auto') {
              target.downgraded = false
              target.dueAction = 'auto'
            } else if (body.action === 'cancel-due') {
              target.dueAt = ''
              target.firedAt = ''
              target.fireState = ''
              target.downgraded = false
              target.notifyDismissed = true
            } else {
              return send(res, 400, { ok: false, error: 'unknown action' })
            }
            target.updatedAt = nowIso()
            await persist()
            return send(res, 200, { ok: true, note: target })
          }
          if (p === '/delete') {
            if (typeof body.id !== 'string') return send(res, 400, { ok: false, error: 'bad args' })
            const notes = await readAll()
            const idx = notes.findIndex((n) => n.id === body.id)
            if (idx === -1) return send(res, 404, { ok: false, error: 'note not found' })
            notes.splice(idx, 1)
            await persist()
            return send(res, 200, { ok: true })
          }
          return send(res, 404, { ok: false, error: 'not found' })
        } catch (e) {
          console.error('session-notes api error:', errText(e))
          return send(res, 500, { ok: false, error: errText(e) })
        }
      }

      return send(res, 404, { ok: false, error: 'not found' })
    },
  }

  const disposers = [ctx.webServer.register(route)]

  // Scheduler + detection: startup order = recover leftovers -> detect (downgrade first) -> sweep (fire overdue).
  const sweepTimer = setInterval(() => { sweep().catch(() => {}) }, SWEEP_INTERVAL_MS)
  const detectTimer = setInterval(() => { detect().catch(() => {}) }, DETECT_INTERVAL_MS)
  const boot = (async () => {
    try {
      await recoverInflight()
      await detect()
      await sweep()
    } catch (e) { console.warn('session-notes boot pass failed:', errText(e)) }
  })()

  // cordis ctx.effect: setup runs immediately, its RETURN VALUE is the disposer -
  // single-layer arrow would dispose the route right after registering it.
  ctx.effect(() => () => {
    clearInterval(sweepTimer)
    clearInterval(detectTimer)
    for (const d of disposers) {
      try { d() } catch { /* noop */ }
    }
    disposers.length = 0
  }, 'dsh-session-notes: route + scheduler cleanup')
}

function validIso(v) {
  if (typeof v !== 'string' || !v) return ''
  const t = Date.parse(v)
  return Number.isFinite(t) ? v : ''
}
