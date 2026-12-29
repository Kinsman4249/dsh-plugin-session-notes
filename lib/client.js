// dsh-session-notes - browser half (resident module): highlight engine + panel/modal/selection UI
//                               + task/status notes + scheduled spawn linkage.
// Ported from the dynamic Cordis package (snote-1/pkg-13): RPC now uses same-origin /session-notes/api/*,
// timers/styles are native; the rest (gap-aware matching, CSS Custom Highlight API,
// 5s reconciliation self-heal) matches the dynamic version line by line. Tasks/scheduling/spawn are resident-only (design doc
// docs/design-working-loop.md).
window.__ModuleLoader__.load({
  id: '@Kinsman4249/dsh-session-notes',
  factory: (require) => {
    const module = { exports: {} }
    const React = require('react')

    // ---- runtime helpers (timers / styles / api) ----
    const timers = new Set()
    const snTimeout = (fn, ms) => { const t = setTimeout(() => { timers.delete(t); fn() }, ms); timers.add(t); return t }
    const snInterval = (fn, ms) => { const t = setInterval(fn, ms); timers.add(t); return t }
    const snDebounce = (fn, ms) => {
      let t = null
      const wrapped = (...a) => { if (t) clearTimeout(t); t = snTimeout(() => { t = null; fn(...a) }, ms) }
      return wrapped
    }
    const clearAllTimers = () => { for (const t of timers) { clearTimeout(t); clearInterval(t) } timers.clear() }

    let styleDisposer = null
    const snInsertStyles = (css) => {
      const tag = document.createElement('style')
      tag.dataset.plugin = '@Kinsman4249/dsh-session-notes'
      tag.textContent = css
      document.head.appendChild(tag)
      styleDisposer = () => { tag.remove() }
    }

    const api = async (path, payload) => {
      const init = payload !== undefined
        ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }
        : { headers: { accept: 'application/json' } }
      try {
        const res = await fetch('/session-notes/api' + path, init)
        return await res.json()
      } catch (e) { return { ok: false, error: String(e) } }
    }

    // Session drafts use the native conversation input shell. A pending note
    // is a real blank session, projected into the sidebar until it is sent.
    const PENDING_STORE = 'session-notes.pending.v1'
    const pendingKey = (sessionId) => 'dsh.conversation.' + sessionId
    const pendingText = (sessionId) => {
      try {
        const raw = localStorage.getItem(pendingKey(sessionId))
        const saved = raw ? JSON.parse(raw).draft : ''
        return typeof saved === 'string' ? saved : ''
      } catch (e) { return '' }
    }
    const rememberDraft = (sessionId, text) => {
      try {
        const raw = localStorage.getItem(pendingKey(sessionId))
        const saved = raw ? JSON.parse(raw) : {}
        localStorage.setItem(pendingKey(sessionId), JSON.stringify(Object.assign({}, saved, { draft: text })))
      } catch (e) {}
    }

    const apply = (ctx) => {
    const slots = ctx.slots
    const sessions = ctx.sessions
    // The workspaces service may arrive after this plugin applies (our inject
    // list only waits for slots/sessions), so look it up at use time instead
    // of capturing it once.
    const getWorkspaces = () => (typeof ctx.get === 'function' ? ctx.get('workspaces') : null)
    const workspaceItems = () => {
      try {
        const snap = getWorkspaces()?.list?.getSnapshot?.()
        return Array.isArray(snap?.items) ? snap.items : []
      } catch (e) { return [] }
    }
    // Find the workspace a draft was made under: by directory path first,
    // then by the current session's membership, then by title.
    const resolveWorkspace = (workspacePath, sessionId, workspaceTitle) => {
      const items = workspaceItems()
      if (workspacePath) {
        const byPath = items.find((w) => w && w.path === workspacePath)
        if (byPath) return byPath
      }
      if (sessionId) {
        const bySession = items.find((w) => w && Array.isArray(w.sessionIds) && w.sessionIds.includes(sessionId))
        if (bySession) return bySession
      }
      if (workspaceTitle) {
        const byTitle = items.find((w) => w && w.title === workspaceTitle)
        if (byTitle) return byTitle
      }
      return null
    }
    const inPendingWorkspace = (entry, id) => {
      if (!entry.workspaceId) return true
      const items = workspaceItems()
      // Service not ready yet: do not hide the draft just because membership
      // cannot be checked.
      if (items.length === 0) return true
      return items.some((w) => w && w.workspaceId === entry.workspaceId
        && Array.isArray(w.sessionIds) && w.sessionIds.includes(id))
    }
    const pending = {}
    const readPending = () => {
      try { return JSON.parse(localStorage.getItem(PENDING_STORE) || '{}') || {} } catch (e) { return {} }
    }
    const savePending = () => {
      try { localStorage.setItem(PENDING_STORE, JSON.stringify(pending)) } catch (e) {}
    }
    Object.assign(pending, readPending())
    const rawSessions = sessions && sessions.list && typeof sessions.list.getSnapshot === 'function'
      ? sessions.list.getSnapshot.bind(sessions.list) : null
    let raw = null
    let projected = null
    let pendingVersion = 0
    let cachedVersion = -1
    let notifying = false
    let notifyQueued = false
    // Remember the real row behind each projected row. If a caller passes a
    // projected snapshot back through sessions.list.set, the pending entry can
    // still be removed without leaving a stuck non-blank row behind.
    const originals = {}
    const lastProjected = {}
    // DSH's publishRetention reads sessions.list.getSnapshot() (our projected
    // view) and writes it back with only retainedBy changed. Recognise such a
    // copy so the real row can be restored instead of sticking as non-blank.
    const isProjectedCopy = (id, row) => {
      const p = lastProjected[id]
      if (!p || !row || p === row) return false
      return row.blank === p.blank && row.title === p.title && row.displayTitle === p.displayTitle
        && row.cwd === p.cwd && row.updatedAt === p.updatedAt
    }
    // A pending draft's session normally shows up in the host list within a
    // moment of creation. If it never arrives (e.g. the app crashed after
    // writing the record), stop showing a ghost row and drop the record.
    const PENDING_GRACE_MS = 120000
    const pendingIsFresh = (entry) => !entry.createdAt || Date.now() - entry.createdAt < PENDING_GRACE_MS
    const sessionProjection = () => rawSessions ? rawSessions() : { ids: [], byId: {} }
    const pendingSessionIds = () => Object.keys(pending).filter((id) => pending[id].text && pending[id].name)
    const mainSessionId = (snapshot) => Object.keys(snapshot.byId || {})
      .find((id) => (snapshot.byId[id].retainedBy?.mainView || 0) > 0)
    const pendingVisible = (id, snapshot) => {
      const entry = pending[id]
      const row = snapshot.byId[id]
      if (!entry || !row || row.running || row.origin === 'subagent' || row.origin === 'side') return false
      if (row.archived) return false
      return inPendingWorkspace(entry, id)
    }
    // A pending session may be created before the host list includes it.
    // Show a synthetic row for it so the draft is visible in the sidebar
    // immediately; once the real row arrives it takes over.
    const pendingSyntheticVisible = (id) => {
      const entry = pending[id]
      if (!entry) return false
      if (!pendingIsFresh(entry)) return false
      return inPendingWorkspace(entry, id)
    }
    const projectSessions = (snapshot) => {
      if (!snapshot || !snapshot.byId) return snapshot
      const ids = Array.from(snapshot.ids || [])
      const byId = {}
      let changed = false
      for (const id of Object.keys(snapshot.byId)) {
        let row = snapshot.byId[id]
        const entry = pending[id]
        const wasOurs = lastProjected[id] === row || isProjectedCopy(id, row)
        const keptRetainedBy = wasOurs && row ? row.retainedBy : undefined
        if (wasOurs && originals[id]) {
          row = keptRetainedBy === undefined ? originals[id]
            : Object.assign({}, originals[id], { retainedBy: keptRetainedBy })
        }
        if (entry && pendingVisible(id, snapshot)) {
          if (!originals[id]) originals[id] = row
          const next = Object.assign({}, row, {
            blank: false, title: entry.name, displayTitle: entry.name, cwd: '',
            updatedAt: Math.max(row.updatedAt || 0, entry.createdAt || 0),
          })
          lastProjected[id] = next
          byId[id] = next
          changed = true
        } else if (row && row.blank === true && pending[id]) {
          originals[id] = row
          byId[id] = Object.assign({}, row, { cwd: '' })
          changed = true
        } else {
          byId[id] = row
          if (wasOurs) {
            delete lastProjected[id]
            delete originals[id]
            changed = true
          }
        }
      }
      // A freshly created note-only session can appear before its workspace
      // membership arrives. Keep it discoverable in the ungrouped area.
      for (const id of pendingSessionIds()) {
        if (byId[id] || !pendingSyntheticVisible(id)) continue
        const entry = pending[id]
        // DSH's sidebar and layout dereference row.retainedBy.mainView directly,
        // so a synthetic row must carry retainedBy (and the usual list fields).
        const synthetic = { id, displayTitle: entry.name, title: entry.name, blank: false,
          running: false, updatedAt: entry.createdAt, cwd: '', retainedBy: {},
          projectionValues: {} }
        lastProjected[id] = synthetic
        byId[id] = synthetic
        ids.push(id)
        changed = true
      }
      return changed ? Object.assign({}, snapshot, { ids, byId }) : snapshot
    }
    // Tell list consumers that the projected view changed. Never call set()
    // synchronously from inside a sessions.list subscriber: zustand notifies
    // listeners immediately, so an unconditional set() there recurses forever
    // and takes the sidebar down. A re-entrant call is coalesced to one later
    // notification instead.
    const refreshPendingView = () => {
      pendingVersion++
      if (!sessions?.list?.set || !rawSessions) return
      if (notifying) { notifyQueued = true; return }
      notifying = true
      try { sessions.list.set(Object.assign({}, rawSessions())) } catch (e) {}
      finally {
        notifying = false
        if (notifyQueued) {
          notifyQueued = false
          snTimeout(() => { refreshPendingView() }, 0)
        }
      }
    }
    if (sessions?.list) {
      sessions.list.getSnapshot = () => {
        const next = sessionProjection()
        if (raw !== next || cachedVersion !== pendingVersion) {
          raw = next
          cachedVersion = pendingVersion
          projected = projectSessions(next)
        }
        return projected
      }
    }
    const sessionBinding = (id) => sessions?.binding?.(id)
    const sessionInput = (id) => {
      try {
        const binding = sessionBinding(id)
        const scope = sessions.scope(id)
        const conv = scope?.get('conversation') || ctx.get('conversation')
        return binding && scope && conv?.input?.for ? conv.input.for(scope) : null
      } catch (e) { return null }
    }
    const activeDraft = (id) => {
      const shell = sessionInput(id)
      const state = shell?.state?.getSnapshot?.()
      // nativeText is what the composer shell currently holds. If it is empty
      // but our stored draft has text, the composer still needs seeding.
      const nativeText = typeof state?.draft === 'string' ? state.draft : ''
      const text = nativeText || pendingText(id)
      const ready = Boolean(shell && state && typeof shell.actions?.setDraft === 'function')
      return { ready, text, nativeText }
    }
    const prepareDraft = (id, text) => {
      const shell = sessionInput(id)
      const actions = shell?.actions
      if (!actions || typeof actions.setDraft !== 'function') return false
      try {
        actions.setDraft(text)
        if (typeof actions.persistDraft === 'function') actions.persistDraft()
        rememberDraft(id, text)
        return true
      } catch (e) { return false }
    }
    const createPendingSession = async (title, text, workspaceId, workspacePath) => {
      if (!sessions || typeof sessions.create !== 'function') throw new Error('Session service unavailable')
      const sessionId = await sessions.create(workspaceId ? { workspaceId } : {})
      if (!sessionId) throw new Error('Session creation returned no id')
      const createdAt = Date.now()
      pending[sessionId] = { sessionId, name: title, text, createdAt, workspaceId: workspaceId || '', workspacePath: workspacePath || '' }
      savePending()
      rememberDraft(sessionId, text)
      refreshPendingView()
      return sessionId
    }
    // Ask the host half to finish the draft: attach the session to its
    // workspace and append a cancelled first turn so the session is no longer
    // blank (header chrome and the Notes button show, like other conversations).
    const finalizeDraft = async (sessionId, title, workspacePath) => {
      try {
        let ok = false
        const callHost = async () => {
          const res = await api('/draft-finalize', {
            sessionId, title: title || '', workspacePath: workspacePath || '',
          })
          ok = Boolean(res && res.ok)
        }
        // Retain the session while the host appends its first (cancelled)
        // turn, so the host has the session live in its store.
        if (sessions && typeof sessions.using === 'function') {
          try {
            await sessions.using(sessionId, { source: 'sessionNotesDraftFinalize' }, async () => { await callHost() })
          } catch (e) { await callHost() }
        } else {
          await callHost()
        }
        return ok
      } catch (e) { return false }
    }
    // Existing pending drafts (saved before workspaceId was resolved) can be
    // matched to their note by text and moved under that note's workspace.
    const migratePendingDrafts = async () => {
      try {
        for (const id of Object.keys(pending)) {
          const entry = pending[id]
          if (!entry || !entry.text || !entry.name) continue
          // Fresh drafts are finalized by the save flow itself; leave them alone.
          if (entry.createdAt && Date.now() - entry.createdAt < 5000) continue
          if (!entry.workspaceId && !entry.workspacePath) {
            const note = S.notes.find((n) => n && n.kind === 'task' && n.noteOnly === true && n.workspacePath
              && (n.note === entry.text || n.title === entry.name))
            const workspace = note ? resolveWorkspace(note.workspacePath, '', note.workspaceTitle) : null
            if (note && workspace) {
              entry.workspaceId = workspace.workspaceId || ''
              entry.workspacePath = workspace.path || note.workspacePath
              savePending()
              refreshPendingView()
            }
          }
          // Idempotent on the host: attach to workspace + append the first
          // (cancelled) turn if the session does not have one yet. Global
          // drafts (no workspace) also get the turn so they list like
          // conversations in Ungrouped.
          await finalizeDraft(id, entry.name, entry.workspacePath)
        }
      } catch (e) {}
    }
    const openPendingSession = async (sessionId) => {
      const entry = pending[sessionId]
      if (!entry) return false
      try {
        const uiWorkspace = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : null
        const binding = sessionBinding(sessionId)
        if (!binding && !uiWorkspace?.openSession) return false
        // Preserve the exact note on the first render of the native composer.
        // Once the user edits it, the native input owns the draft.
        const persist = () => {
          try {
            const input = activeDraft(sessionId)
            if (!input.ready) return false
            if (!input.nativeText && entry.text) prepareDraft(sessionId, entry.text)
            rememberDraft(sessionId, input.text || entry.text)
            return true
          } catch (e) { return false }
        }
        const open = () => {
          persist()
          if (uiWorkspace?.openSession) uiWorkspace.openSession(sessionId)
          else if (sessions.open) sessions.open(sessionId)
          return true
        }
        open()
        snTimeout(() => { persist() }, 160)
        return true
      } catch (e) { return false }
    }
    const pendingUserTitle = (sessionId, title) => {
      const entry = pending[sessionId]
      if (!entry || typeof title !== 'string' || !title.trim()) return Promise.resolve(false)
      const name = title.trim()
      entry.name = name
      savePending()
      refreshPendingView()
      return sessions.using(sessionId, { source: 'sessionNotesDraftTitle' }, (reference) =>
        reference.binding.session.rename(name)).then((result) => Boolean(result?.ok), () => false)
    }
    const settlePending = (sessionId) => {
      const entry = pending[sessionId]
      if (!entry) return false
      const row = sessionProjection().byId?.[sessionId]
      let blank
      try {
        const host = sessions.binding?.(sessionId)
        blank = host?.session?.projections?.faceOf('sessionListMetadata')?.getSnapshot?.()?.blank
      } catch (e) {}
      const input = activeDraft(sessionId)
      if (blank === false || row?.running || (row && !row.blank && row.updatedAt > entry.createdAt)
          || (input.ready && !input.text && entry.promoted)
          || (!row && !pendingIsFresh(entry))) {
        delete pending[sessionId]
        savePending()
        return true
      }
      return false
    }
    if (sessions?.list?.subscribe) sessions.list.subscribe(() => {
      let changed = false
      for (const id of pendingSessionIds()) {
        if (settlePending(id)) changed = true
      }
      // The wrapper re-projects lazily; only a real settle needs a notification.
      if (changed) refreshPendingView()
    })
    try {
      const ws = getWorkspaces()
      if (ws?.list?.subscribe) ws.list.subscribe(refreshPendingView)
    } catch (e) {}
    // Sweep stale pending records left behind by an earlier crash once the
    // plugin has settled, without blocking apply().
    snTimeout(() => {
      let changed = false
      for (const id of pendingSessionIds()) {
        if (settlePending(id)) changed = true
      }
      if (changed) refreshPendingView()
    }, 0)
    ctx.effect(() => () => {
      if (rawSessions) sessions.list.getSnapshot = rawSessions
    }, 'session-notes: restore session list')

    // ---------- shared store (closure-scoped, shared by all slot entries) ----------
    const S = {
      notes: [], loaded: false, error: null,
      sessionId: null, workspacePath: null, workspaceTitle: null,
      inputActions: null, draftText: '',
      panelOpen: false, filter: 'all',
      sel: null, editing: null, toast: null,
      spawning: null,
    }
    const listeners = new Set()
    const emit = () => { for (const fn of Array.from(listeners)) { try { fn() } catch (e) {} } }
    const useStore = () => {
      const force = React.useState(0)[1]
      React.useEffect(() => {
        const fn = () => force((v) => v + 1)
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      }, [])
      return S
    }

    const showToast = (text, ms) => {
      S.toast = text
      emit()
      snTimeout(() => { if (S.toast === text) { S.toast = null; emit() } }, ms || 2400)
    }
    const showErr = (prefix, e) => {
      showToast(prefix + ': ' + String((e && e.message) || e || ''), 6000)
    }

    const clearBrowserSelection = () => {
      try { const sel = window.getSelection(); if (sel) sel.removeAllRanges() } catch (e) {}
    }

    let lastDiagKey = ''
    const diag = (key, data) => {
      if (key === lastDiagKey) return
      lastDiagKey = key
      void api('/diag', Object.assign({ key }, data))
    }

    const replaceNote = (note) => {
      const i = S.notes.findIndex((x) => x.id === note.id)
      if (i >= 0) S.notes[i] = note; else S.notes.push(note)
    }

    // ---------- host RPC ----------
    const loadNotes = async () => {
      try {
        const res = await api('/list')
        if (res && res.ok) { S.notes = Array.isArray(res.notes) ? res.notes : []; S.loaded = true; S.error = null }
        else S.error = (res && res.error) || 'load failed'
      } catch (e) { S.error = String(e) }
      emit()
      applyAll()
      if (S.loaded) migratePendingDrafts()
    }
    const addNoteRpc = async (payload) => {
      const res = await api('/add', payload)
      if (res && res.ok) {
        if (res.note.kind === 'status') {
          // Status note replace semantics: remove old status notes for the same workspace.
          S.notes = S.notes.filter((x) => !(x.kind === 'status' && x.workspacePath === res.note.workspacePath))
        }
        S.notes.push(res.note); emit(); applyAll(); return res.note
      }
      throw new Error((res && res.error) || 'unknown')
    }
    const addNote = async (quote, text) => {
      try {
        const note = await addNoteRpc({
          sessionId: S.sessionId || '', workspacePath: S.workspacePath || '',
          workspaceTitle: S.workspaceTitle || '', quote: quote, note: text,
        })
        showToast('Note saved')
        return note
      } catch (e) { showErr('Save failed', e); return null }
    }
    const addManualNote = async (scope, quote, text, extra) => {
      try {
        const payload = Object.assign({ quote: quote, note: text, workspaceTitle: S.workspaceTitle || '' }, extra || {})
        if (scope === 'session') { payload.sessionId = S.sessionId || ''; payload.workspacePath = S.workspacePath || '' }
        else if (scope === 'workspace') { payload.sessionId = ''; payload.workspacePath = S.workspacePath || '' }
        else { payload.sessionId = ''; payload.workspacePath = '' }
        if (payload.kind === 'status') {
          // Status notes: force workspace ownership (fall back to a normal note if no workspace).
          if (S.workspacePath) { payload.sessionId = ''; payload.workspacePath = S.workspacePath }
          else { payload.kind = 'note'; showToast('No current directory; status notes need a workspace, saved as a global note') }
        }
        if (scope === 'session' && !S.sessionId && payload.kind !== 'status') { showToast('No open session; saved as a global note') }
        const note = await addNoteRpc(payload)
        showToast(payload.kind === 'status' ? 'Current status updated' : payload.kind === 'task' ? 'Task created' : 'Note created')
        return note
      } catch (e) { showErr('Save failed', e); return null }
    }
    // Record a task from a selection (switch the type to Task in the note dialog).
    const addTaskFromSelection = async (quote, text, extra) => {
      try {
        const note = await addNoteRpc(Object.assign({
          sessionId: S.sessionId || '', workspacePath: S.workspacePath || '',
          workspaceTitle: S.workspaceTitle || '', quote, note: text,
        }, extra || {}))
        showToast('Task created')
        return note
      } catch (e) { showErr('Save failed', e); return null }
    }
    const updateNote = async (id, text) => {
      try {
        const res = await api('/update', { id, note: text })
        if (res && res.ok) {
          replaceNote(res.note)
          emit(); applyAll(); showToast('Updated')
          return res.note
        }
        showErr('Update failed', (res && res.error) || new Error('unknown'))
        return null
      } catch (e) { showErr('Update failed', e); return null }
    }
    const updateTask = async (id, patch) => {
      try {
        const res = await api('/update', Object.assign({ id }, patch))
        if (res && res.ok) { replaceNote(res.note); emit(); applyAll(); return res.note }
        showErr('Update failed', (res && res.error) || new Error('unknown'))
        return null
      } catch (e) { showErr('Update failed', e); return null }
    }
    const statusSet = async (text) => {
      try {
        const res = await api('/status-set', {
          workspacePath: S.workspacePath || '', workspaceTitle: S.workspaceTitle || '',
          sessionId: S.sessionId || '', text,
        })
        if (res && res.ok) { replaceNote(res.note); emit(); showToast('Current status updated'); return res.note }
        showErr('Save failed', (res && res.error) || new Error('unknown'))
        return null
      } catch (e) { showErr('Save failed', e); return null }
    }
    const ackNote = async (id, action) => {
      try {
        const res = await api('/ack', { id, action })
        if (res && res.ok) { if (res.note) replaceNote(res.note); emit(); return true }
        showErr('Operation failed', (res && res.error) || new Error('unknown'))
        return false
      } catch (e) { showErr('Operation failed', e); return false }
    }
    const openSession = (sessionId) => {
      // dsh >= 0.1.6-alpha.2: ISessions.open was removed (Client Session ownership refactor,
      // navigation belongs to view owners); session navigation uses uiWorkspace.openSession;
      // old sessions.open remains as a fallback.
      try {
        const uiWorkspace = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined
        if (uiWorkspace && typeof uiWorkspace.openSession === 'function') { uiWorkspace.openSession(sessionId); return true }
      } catch (e) {}
      try {
        const sessions = ctx.sessions
        if (sessions && typeof sessions.open === 'function') { sessions.open(sessionId); return true }
      } catch (e) {}
      return false
    }
    const spawnTask = async (id, noteOnly, draftText) => {
      if (S.spawning) { showToast('Opening a new session...'); return null }
      S.spawning = id; emit()
      try {
        const draft = typeof draftText === 'string' ? draftText.trim() : ''
        if (noteOnly === true && draft) {
          const note = S.notes.find((n) => n.id === id)
          const title = (note && note.title || '').trim() || draft.split('\n')[0].slice(0, 200)
          const workspace = resolveWorkspace(note?.workspacePath || S.workspacePath || '', S.sessionId, note?.workspaceTitle || S.workspaceTitle)
          const wsPath = workspace?.path || note?.workspacePath || S.workspacePath || ''
          const sessionId = await createPendingSession(title, draft, workspace?.workspaceId, wsPath)
          await pendingUserTitle(sessionId, title)
          await finalizeDraft(sessionId, title, wsPath)
          showToast('Pending session saved')
          openPendingSession(sessionId)
          return sessionId
        }
      const res = await api('/spawn', { id, noteOnly: noteOnly === true })
        if (res && res.ok && res.sessionId) {
          showToast(noteOnly === true ? 'Note-only session opened OK' : 'New session opened OK')
          loadNotes()
          snTimeout(() => { if (!openSession(res.sessionId)) showToast('New session: ' + String(res.sessionId).slice(0, 18) + '... (see sidebar)', 5000) }, 350)
          return res.sessionId
        }
        showErr('Failed to open new session', (res && res.error) || new Error('unknown'))
        return null
      } catch (e) { showErr('Failed to open new session', e); return null }
      finally { S.spawning = null; emit() }
    }
    const deleteNote = async (id) => {
      try {
        const res = await api('/delete', { id })
        if (res && res.ok) {
          S.notes = S.notes.filter((x) => x.id !== id)
          emit(); applyAll(); showToast('Deleted')
        } else showErr('Delete failed', (res && res.error) || new Error('unknown'))
      } catch (e) { showErr('Delete failed', e) }
    }

    const sendToComposer = (n) => {
      const actions = S.inputActions
      if (!actions || typeof actions.setDraft !== 'function') { showToast('No composer available', 3600); return false }
      const parts = []
      if (n.note) parts.push(n.note)
      if (n.quote) parts.push('> ' + n.quote)
      const text = parts.join('\n\n')
      const draft = S.draftText || ''
      try {
        actions.setDraft(draft ? draft + '\n\n' + text : text)
        showToast('Appended to composer')
        return true
      } catch (e) { showErr('Insert failed', e); return false }
    }

    // ---------- highlight engine ----------
    const supportsHighlight = typeof Highlight !== 'undefined'
      && typeof CSS !== 'undefined' && CSS.highlights !== undefined && CSS.highlights !== null

    let container = null
    let mo = null
    let noteRanges = []
    const reapply = snDebounce(() => { applyAll() }, 400)

    const findScrollParent = (el) => {
      let node = el
      while (node && node.nodeType === 1) {
        if (node === document.body || node === document.documentElement) return null
        const style = window.getComputedStyle(node)
        const oy = style.overflowY
        if ((oy === 'auto' || oy === 'scroll') && node.clientHeight > 120) return node
        node = node.parentNode
      }
      return null
    }

    const observeContainer = () => {
      if (mo || !container) return
      mo = new MutationObserver(() => { reapply() })
      mo.observe(container, { childList: true, subtree: true, characterData: true })
    }

    const registerContainer = (el) => {
      if (el === container) return
      if (mo) { mo.disconnect(); mo = null }
      container = el
      observeContainer()
    }

    const collectTextNodes = (root) => {
      const nodes = []
      const walk = (node) => {
        for (let n = node.firstChild; n; n = n.nextSibling) {
          if (n.nodeType === 3) {
            if (n.nodeValue && n.nodeValue.trim().length > 0) nodes.push(n)
          } else if (n.nodeType === 1) {
            const tag = n.tagName
            if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEXTAREA' || tag === 'INPUT') continue
            if (n.hasAttribute && n.hasAttribute('data-snote-ui')) continue
            walk(n)
          }
        }
      }
      walk(root)
      return nodes
    }

    // ---------- gap-aware full-text assembly (matches Selection.toString semantics) ----------
    const BLOCK_TAGS = { P: 1, DIV: 1, LI: 1, UL: 1, OL: 1, TABLE: 1, THEAD: 1, TBODY: 1, TR: 1, TD: 1, TH: 1, PRE: 1, BLOCKQUOTE: 1, H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1, HR: 1, SECTION: 1, ARTICLE: 1, ASIDE: 1, HEADER: 1, FOOTER: 1, FIGURE: 1, DL: 1, DT: 1, DD: 1, DETAILS: 1, SUMMARY: 1 }

    const nearestBlock = (node) => {
      let n = node.parentNode
      while (n && n.nodeType === 1 && n !== document.body) {
        if (BLOCK_TAGS[n.tagName]) return n
        n = n.parentNode
      }
      return null
    }

    const subtreeHasBr = (node) => {
      if (node.nodeType === 1) {
        if (node.tagName === 'BR') return true
        for (let c = node.firstChild; c; c = c.nextSibling) if (subtreeHasBr(c)) return true
      }
      return false
    }

    // true when a visual line break sits between DOM-adjacent collected nodes a and b
    const hasBreakBetween = (a, b) => {
      const chain = new Set()
      let n = a
      while (n) { chain.add(n); n = n.parentNode }
      let lca = b
      while (lca && !chain.has(lca)) lca = lca.parentNode
      if (!lca) return true
      n = a
      while (n !== lca) {
        let s = n.nextSibling
        while (s) { if (subtreeHasBr(s)) return true; s = s.nextSibling }
        n = n.parentNode
      }
      n = b
      while (n !== lca) {
        let s = n.previousSibling
        while (s) { if (subtreeHasBr(s)) return true; s = s.previousSibling }
        n = n.parentNode
      }
      return false
    }

    const gapRange = document.createRange()
    // the gap text the browser itself would surface between two adjacent collected nodes:
    // '\n' across block/br boundaries, verbatim whitespace nodes inline, '' when truly adjacent
    const gapBetween = (prev, cur) => {
      if (nearestBlock(prev) !== nearestBlock(cur)) return '\n'
      if (hasBreakBetween(prev, cur)) return '\n'
      try {
        gapRange.setStart(prev, prev.nodeValue.length)
        gapRange.setEnd(cur, 0)
        const t = gapRange.toString()
        return t // '' when inline-adjacent; whitespace when skipped whitespace nodes sit between
      } catch (e) { return '\n' }
    }

    const foldWs = (s) => {
      let out = ''
      const map = []
      let i = 0
      while (i < s.length) {
        const ch = s.charAt(i)
        if (/[\s\u00a0]/.test(ch)) {
          let j = i
          while (j < s.length && /[\s\u00a0]/.test(s.charAt(j))) j++
          out += ' '
          map.push(i)
          i = j
        } else {
          out += ch
          map.push(i)
          i++
        }
      }
      return { text: out, map }
    }

    const clearMarkHighlights = () => {
      if (!container) return
      const marks = container.querySelectorAll('mark.snote-mark')
      for (let i = 0; i < marks.length; i++) {
        const m = marks[i]
        const parent = m.parentNode
        if (!parent) continue
        while (m.firstChild) parent.insertBefore(m.firstChild, m)
        parent.removeChild(m)
        if (parent.normalize) parent.normalize()
      }
    }

    const clearApiHighlights = () => {
      noteRanges = []
      try {
        for (const key of Array.from(CSS.highlights.keys())) {
          if (key.indexOf('snote-') === 0) CSS.highlights.delete(key)
        }
      } catch (e) {}
    }

    const wrapOrigin = (spans, origStart, origEnd, note, stats) => {
      for (let i = 0; i < spans.length; i++) {
        try {
          const sp = spans[i]
          const node = sp.node
          if (!node.parentNode) continue
          const len = node.nodeValue.length
          const nodeStart = sp.start
          const nodeEnd = nodeStart + len
          if (nodeEnd <= origStart || nodeStart >= origEnd) continue
          const s = Math.max(0, origStart - nodeStart)
          const e = Math.min(len, origEnd - nodeStart)
          let target = node
          if (e < len) target.splitText(e)
          let inner = target
          if (s > 0) inner = target.splitText(s)
          const mark = document.createElement('mark')
          mark.className = 'snote-mark'
          mark.setAttribute('data-snote-id', note.id)
          mark.setAttribute('title', (note.note || '').slice(0, 140))
          const parent = inner.parentNode
          parent.insertBefore(mark, inner)
          mark.appendChild(inner)
          stats.wrapped += 1
        } catch (e) { stats.errors += 1 }
      }
    }

    function applyAll() {
      if (!container) { diag('no-container', {}); return }
      if (mo) { mo.disconnect(); mo = null }
      const stats = { mine: 0, hit: 0, wrapped: 0, errors: 0 }
      const restoreObserver = () => {
        window.setTimeout(function () {
          try { observeContainer() } catch (e) {}
        }, 60)
      }
      try {
        if (supportsHighlight) clearApiHighlights()
        clearMarkHighlights()
        const sid = S.sessionId
        if (!sid) { diag('no-session', {}); restoreObserver(); return }
        const mine = S.notes.filter((n) => n.sessionId === sid && n.quote && n.quote.trim().length > 1)
        stats.mine = mine.length
        if (mine.length === 0) { restoreObserver(); return }
        const nodes = collectTextNodes(container)
        if (nodes.length === 0) { diag('no-text-nodes', { mine: mine.length }); restoreObserver(); return }
        let full = ''
        const spans = []
        for (let i = 0; i < nodes.length; i++) {
          if (i > 0) full += gapBetween(nodes[i - 1], nodes[i])
          spans.push({ node: nodes[i], start: full.length })
          full += nodes[i].nodeValue
        }
        const folded = foldWs(full)
        const ranges = []
        for (let k = 0; k < mine.length; k++) {
          const note = mine[k]
          const q = foldWs(note.quote.trim()).text
          if (!q) continue
          const at = folded.text.indexOf(q)
          if (at === -1) continue
          stats.hit += 1
          const origStart = folded.map[at]
          const origEnd = folded.map[at + q.length - 1] + 1
          if (supportsHighlight) {
            let startNode = null
            let startOff = 0
            let endNode = null
            let endOff = 0
            for (let i = 0; i < spans.length; i++) {
              const sp = spans[i]
              const nodeLen = sp.node.nodeValue.length
              const nodeStart = sp.start
              const nodeEnd = nodeStart + nodeLen
              if (nodeEnd <= origStart || nodeStart >= origEnd) continue
              if (startNode === null) { startNode = sp.node; startOff = Math.max(0, origStart - nodeStart) }
              endNode = sp.node
              endOff = Math.min(nodeLen, origEnd - nodeStart)
            }
            if (startNode !== null && endNode !== null) {
              try {
                const range = document.createRange()
                range.setStart(startNode, startOff)
                range.setEnd(endNode, endOff)
                ranges.push({ id: note.id, range })
                stats.wrapped += 1
              } catch (e) { stats.errors += 1 }
            }
          } else {
            wrapOrigin(spans, origStart, origEnd, note, stats)
          }
        }
        if (supportsHighlight && ranges.length > 0) {
          try {
            const group = new Highlight()
            for (let i = 0; i < ranges.length; i++) group.add(ranges[i].range)
            CSS.highlights.set('snote-hl', group)
            noteRanges = ranges
          } catch (e) { diag('highlight-register-failed', { error: String(e) }) }
        }
        if (stats.hit === 0) diag('no-hit', { mine: mine.length, sample: mine[0].quote.slice(0, 60) })
      } finally {
        restoreObserver()
      }
      if (stats.wrapped > 0 || stats.errors > 0) diag('applied:' + stats.mine + '/' + stats.hit + '/' + stats.wrapped + '/' + stats.errors + (supportsHighlight ? '/api' : '/mark'), stats)
    }

    snInterval(function () {
      if (!container) return
      const sid = S.sessionId
      const mine = sid ? S.notes.filter(function (n) { return n.sessionId === sid && n.quote && n.quote.trim().length > 1 }).length : 0
      if (supportsHighlight) {
        let alive = 0
        for (let i = 0; i < noteRanges.length; i++) {
          const sc = noteRanges[i].range.startContainer
          if (sc && sc.isConnected) alive += 1
        }
        if (mine !== alive) applyAll()
      } else {
        const have = container.querySelectorAll('mark.snote-mark').length
        if (mine !== have) applyAll()
      }
    }, 5000)

    // Light polling: auto-spawn results, badges, detection downgrades appear automatically (design doc section 6).
    snInterval(function () {
      if (S.loaded && (S.panelOpen || S.notes.some((n) => n.kind === 'task'))) loadNotes()
    }, 25000)

    const rangeAlive = (nr) => {
      try { return nr.range.startContainer && nr.range.startContainer.isConnected } catch (e) { return false }
    }

    const revealNote = (id) => {
      if (!container) { showToast('Message area not ready'); return }
      applyAll()
      if (supportsHighlight) {
        const nr = noteRanges.find((x) => x.id === id)
        if (!nr || !rangeAlive(nr)) { showToast('Highlighted text not found (message may not be loaded)', 3600); return }
        const el = nr.range.startContainer.parentElement
        try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }) } catch (e) { el.scrollIntoView() }
        return
      }
      const cssEscape = (s) => ((window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&'))
      const mark = container.querySelector('mark.snote-mark[data-snote-id="' + cssEscape(id) + '"]')
      if (!mark) { showToast('Highlighted text not found (message may not be loaded)', 3600); return }
      try { mark.scrollIntoView({ behavior: 'smooth', block: 'center' }) } catch (e) { mark.scrollIntoView() }
      mark.classList.remove('snote-flash')
      void mark.offsetWidth
      mark.classList.add('snote-flash')
    }

    const handleSelectionChange = () => {
      try {
        const sel = window.getSelection()
        if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
          if (S.sel) { S.sel = null; emit() }
          return
        }
        const range = sel.getRangeAt(0)
        const common = range.commonAncestorContainer
        const commonEl = common.nodeType === 1 ? common : common.parentNode
        if (!container || !commonEl || !container.contains(commonEl)) {
          if (S.sel) { S.sel = null; emit() }
          return
        }
        const text = sel.toString()
        const trimmed = text.replace(/\s+/g, ' ').trim()
        if (trimmed.length < 2) return
        const rect = range.getBoundingClientRect()
        S.sel = { x: rect.left + rect.width / 2, y: rect.top, quote: trimmed }
        emit()
      } catch (e) {}
    }

    const openView = (id) => {
      const n = S.notes.find((x) => x.id === id)
      if (n) { S.editing = { mode: 'view', id: n.id, quote: n.quote, text: n.note, noteObj: n }; emit() }
    }

    // ---------- task helpers ----------
    const toLocalInput = (iso) => {
      if (!iso) return ''
      const d = new Date(iso)
      if (isNaN(d.getTime())) return ''
      const p = (v) => (v < 10 ? '0' : '') + v
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes())
    }
    const fromLocalInput = (v) => {
      if (!v) return ''
      const t = new Date(v)
      return isNaN(t.getTime()) ? '' : t.toISOString()
    }
    const quickDue = (kind) => {
      const d = new Date()
      if (kind === 'morning') {
        d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0)
      } else {
        d.setTime(d.getTime() + 5 * 3600_000)
      }
      return toLocalInput(d.toISOString())
    }
    /** Task schedule badge (design doc section 6). */
    const taskDueBadge = (n) => {
      if (!n || n.kind !== 'task') return null
      if (n.fireState === 'failed') return { cls: 'snote-badge-fail', text: 'Start failed - retry available' }
      if (n.done) return null
      if (n.dueAt && !n.firedAt) {
        if (n.originLost && n.downgraded) return { cls: 'snote-badge-warn', text: 'Source session deleted - downgraded to reminder' }
        if (Date.parse(n.dueAt) > Date.now()) return { cls: 'snote-badge-info', text: 'Scheduled ' + fmtTime(n.dueAt) + (n.dueAction === 'notify' ? ' - notify only' : ' - auto start') }
        return { cls: 'snote-badge-info', text: 'Pending trigger' }
      }
      if (n.firedAt && !n.notifyDismissed && !(n.spawnLog || []).length) return { cls: 'snote-badge-warn', text: 'Due, waiting' }
      if ((n.spawnLog || []).length) {
        const last = n.spawnLog[n.spawnLog.length - 1]
        return { cls: 'snote-badge-ok', text: (last.auto ? 'Auto' : 'Manual') + ' start ' + fmtTime(last.at) }
      }
      return null
    }

    // ---------- components ----------
    const Anchor = (props) => {
      const ref = React.useRef(null)
      const sessionId = props.sessionId
      const ws = typeof props.useWorkspaces === 'function'
        ? props.useWorkspaces(function (snap) { return snap })
        : undefined
      const draftText = typeof props.useInput === 'function'
        ? props.useInput(function (st) { return (st && st.draft) || '' })
        : ''

      S.draftText = draftText

      React.useEffect(() => {
        S.inputActions = props.inputActions || null
      }, [props.inputActions])

      React.useEffect(() => {
        S.sessionId = sessionId || null
        let path = null
        let title = null
        if (ws && ws.items && sessionId) {
          for (let i = 0; i < ws.items.length; i++) {
            const w = ws.items[i]
            if (w.sessionIds && w.sessionIds.indexOf(sessionId) !== -1) { path = w.path; title = w.title; break }
          }
        }
        S.workspacePath = path
        S.workspaceTitle = title
        emit()
        applyAll()
      }, [sessionId, ws])

      React.useEffect(() => {
        const el = ref.current
        if (!el) return undefined
        let tries = 0
        let done = false
        const tryInstall = () => {
          if (done) return
          const c = findScrollParent(el)
          if (c) { done = true; registerContainer(c); applyAll(); return }
          if (tries++ < 30) window.requestAnimationFrame(tryInstall)
        }
        tryInstall()
        return () => { done = true; registerContainer(null) }
      }, [])

      React.useEffect(() => {
        const onUp = (ev) => {
          if (ev && ev.target && ev.target.closest && ev.target.closest('[data-snote-ui]')) return
          window.requestAnimationFrame(handleSelectionChange)
        }
        document.addEventListener('mouseup', onUp)
        return () => document.removeEventListener('mouseup', onUp)
      }, [])

      return React.createElement('div', { ref, 'data-snote-anchor': true, style: { display: 'none' } })
    }

    const HeroOption = (props) => {
      useStore()
      React.useEffect(() => {
        if (props.sessionId && S.sessionId !== props.sessionId) {
          S.sessionId = props.sessionId
          emit()
        }
      }, [props.sessionId])
      const openTaskEditor = () => {
        if (props.sessionId) S.sessionId = props.sessionId
        S.editing = { mode: 'new-session-task', scope: 'workspace' }
        emit()
      }
      return React.createElement('button', {
        className: 'snote-hero-btn', type: 'button',
        title: 'Start a new session with a note; the opening message goes into chat without inference',
        onClick: openTaskEditor,
      }, 'New session with note')
    }

    const SelButton = (props) => {
      const sel = props.sel
      return React.createElement('button', {
        className: 'snote-selbtn', 'data-snote-ui': true,
        style: {
          left: Math.max(12, Math.min(sel.x, window.innerWidth - 130)) + 'px',
          top: Math.max(64, sel.y - 46) + 'px',
        },
        onClick: () => { S.editing = { mode: 'new', quote: sel.quote }; S.sel = null; emit() },
      }, 'Note')
    }

    const Editor = (props) => {
      const editing = props.editing
      const isView = editing.mode === 'view'
      const isNewSessionTask = editing.mode === 'new-session-task'
      const notePair = React.useState('')
      const sessionTitlePair = React.useState('')
      const quotePair = React.useState('')
      const scopePair = React.useState('session')
      const kindPair = React.useState('note')
      const nextPair = React.useState('')
      const doneWhenPair = React.useState('')
      const duePair = React.useState('')
      const dueActionPair = React.useState('auto')
      const presetPair = React.useState('')
      const noteOnlyPair = React.useState(false)
      const note = notePair[0]; const setNote = notePair[1]
      const sessionTitle = sessionTitlePair[0]; const setSessionTitle = sessionTitlePair[1]
      const quote = quotePair[0]; const setQuote = quotePair[1]
      const scope = scopePair[0]; const setScope = scopePair[1]
      const kind = kindPair[0]; const setKind = kindPair[1]
      const next = nextPair[0]; const setNext = nextPair[1]
      const doneWhen = doneWhenPair[0]; const setDoneWhen = doneWhenPair[1]
      const dueLocal = duePair[0]; const setDueLocal = duePair[1]
      const dueAction = dueActionPair[0]; const setDueAction = dueActionPair[1]
      const preset = presetPair[0]; const setPreset = presetPair[1]
      const noteOnly = noteOnlyPair[0]; const setNoteOnly = noteOnlyPair[1]
      const areaRef = React.useRef(null)

      React.useEffect(() => {
        const src = editing.noteObj
        setNote(editing.mode === 'edit' ? (editing.text || '') : '')
        setSessionTitle(isNewSessionTask ? '' : (src && src.title ? src.title : ''))
        setQuote(editing.mode === 'manual' || isNewSessionTask ? '' : (editing.quote || ''))
        const defScope = editing.scope || (S.filter === 'workspace' ? 'workspace' : S.filter === 'session' ? 'session' : 'global')
        setScope(defScope)
        setKind(isNewSessionTask ? 'task' : (src && src.kind ? src.kind : 'note'))
        setNext(src && src.next ? src.next : '')
        setDoneWhen(src && src.doneWhen ? src.doneWhen : '')
        setDueLocal(src && src.dueAt ? toLocalInput(src.dueAt) : '')
        setDueAction(src && src.dueAction === 'notify' ? 'notify' : 'auto')
        setPreset(src && src.preset ? src.preset : '')
        setNoteOnly(isNewSessionTask ? true : (src && src.noteOnly === true))
        if (editing.mode !== 'view') {
          snTimeout(() => { if (areaRef.current && areaRef.current.focus) areaRef.current.focus() }, 30)
        }
      }, [editing])

      const close = () => { S.editing = null; emit() }

      const save = async () => {
        const t = note.trim()
        const k = kind
        let saved = null
        if (isNewSessionTask) {
          if (!t) { showToast('Enter a note first'); return null }
          const chosenTitle = sessionTitle.trim()
          if (!chosenTitle) { showToast('Enter a session title first'); return null }
          const extra = {
            kind: 'task',
            title: chosenTitle,
            next: next.trim(),
            doneWhen: doneWhen.trim(),
            dueAt: fromLocalInput(dueLocal),
            dueAction,
            preset: preset.trim(),
            noteOnly: true,
          }
          // The editor prepares a pending draft, not a model turn.
          // Keep its title for the sidebar; the note text is the editable draft.
          const task = Object.assign({}, extra, { draftText: t, draftTitle: chosenTitle, draftQuote: quote.trim() })
          saved = await addManualNote('workspace', quote.trim(), t, task)
          if (saved) {
            const workspace = resolveWorkspace(saved.workspacePath || S.workspacePath || '', S.sessionId, saved.workspaceTitle || S.workspaceTitle)
            const wsPath = workspace?.path || saved.workspacePath || S.workspacePath || ''
            try {
              const sessionId = await createPendingSession(chosenTitle, t, workspace?.workspaceId, wsPath)
              await pendingUserTitle(sessionId, chosenTitle)
              await finalizeDraft(sessionId, chosenTitle, wsPath)
              showToast('Pending session saved')
              await openPendingSession(sessionId)
            } catch (e) { showErr('Failed to create pending session', e) }
          }
          close()
          return saved
        }
        if (k === 'status' && S.workspacePath) {
          // Status notes: new uses replace semantics; edit keeps kind and updates text.
          saved = editing.mode === 'edit' && editing.id
            ? await updateTask(editing.id, { note: t, kind: 'status' })
            : await statusSet(t)
          if (editing.mode === 'new') clearBrowserSelection()
          close()
          return saved
        }
        const extra = k === 'task' ? {
          kind: 'task',
          ...(sessionTitle.trim() ? { title: sessionTitle.trim() } : {}),
          next: next.trim(),
          doneWhen: doneWhen.trim(),
          dueAt: fromLocalInput(dueLocal),
          dueAction,
          preset: preset.trim(),
          noteOnly: noteOnly === true,
        } : { kind: k }
        if (editing.mode === 'edit') {
          if (t || (editing.quote || '').trim()) saved = await updateTask(editing.id, Object.assign({ note: t }, extra))
        } else if (editing.mode === 'manual') {
          const q = quote.trim()
          if (t || q) saved = await addManualNote(scope, q, t, extra)
        } else {
          if (t) saved = await addTaskFromSelection(editing.quote, t, extra)
        }
        if (editing.mode === 'new') clearBrowserSelection()
        close()
        return saved
      }
      const saveAndSend = async () => {
        const saved = await save()
        if (saved) sendToComposer(saved)
      }
      // NEW mode: send the quote straight to the composer WITHOUT saving a note.
      const sendNewOnly = () => {
        sendToComposer({ id: '', quote: editing.quote, note: note.trim() })
        if (editing.mode === 'new') clearBrowserSelection()
        close()
      }

      const enterEdit = () => {
        S.editing = { mode: 'edit', id: editing.id, quote: editing.quote, text: editing.text, noteObj: editing.noteObj, from: 'view' }
        emit()
      }
      const cancelEdit = () => {
        if (editing.from === 'view') {
          S.editing = { mode: 'view', id: editing.id, quote: editing.quote, text: editing.text, noteObj: editing.noteObj }
        } else {
          S.editing = null
        }
        emit()
      }
      const viewSend = () => {
        sendToComposer({ id: editing.id, quote: editing.quote, note: editing.text })
      }
      const viewDelete = () => {
        if (window.confirm('Delete this note?')) { deleteNote(editing.id); close() }
      }

      const title = isView ? (editing.noteObj && editing.noteObj.kind === 'task' ? 'Task' : 'Note')
        : isNewSessionTask ? 'New session with note' : editing.mode === 'edit' ? 'Edit' : editing.mode === 'manual' ? 'New' : 'Note'
      const scopeRow = editing.mode === 'manual' && kind !== 'status'
        ? React.createElement('div', { className: 'snote-scope-row' },
            React.createElement('span', { className: 'snote-scope-label' }, 'Scope'),
            React.createElement('select', {
              className: 'snote-select', value: scope,
              onChange: (e) => setScope(e.target.value),
            },
              React.createElement('option', { value: 'session' }, 'This session' + (S.sessionId ? '' : ' (not open; will save globally)')),
              React.createElement('option', { value: 'workspace' }, 'Current directory' + (S.workspaceTitle ? '(' + S.workspaceTitle + ')' : '')),
              React.createElement('option', { value: 'global' }, 'Global DSH'),
            ),
          )
        : null
      const quoteBlock = editing.mode === 'manual' || isNewSessionTask
        ? React.createElement('textarea', {
            className: 'snote-quote-input', value: quote,
            placeholder: 'Quoted text (optional; highlights when matched in the session)',
            onChange: (e) => setQuote(e.target.value),
          })
        : ((editing.quote || '').trim()
            ? React.createElement('div', { className: 'snote-quote' }, '"' + (editing.quote.length > 300 ? editing.quote.slice(0, 300) + '...' : editing.quote) + '"')
            : null)
      const titleField = isNewSessionTask
        ? React.createElement('input', {
            className: 'snote-task-input', value: sessionTitle,
            placeholder: 'Session title (shown in the sidebar)',
            'aria-label': 'Session title', maxLength: 200,
            onChange: (e) => setSessionTitle(e.target.value),
          })
        : null

      // ---- Task fields (kind === 'task' and not view mode) ----
      const taskFields = (kind === 'task' && !isView)
        ? React.createElement('div', { className: 'snote-task-fields' },
            React.createElement('input', { className: 'snote-task-input', value: next, placeholder: 'Next step: action to take on resume (optional)', onChange: (e) => setNext(e.target.value) }),
            React.createElement('input', { className: 'snote-task-input', value: doneWhen, placeholder: 'Done when: what counts as complete (optional)', onChange: (e) => setDoneWhen(e.target.value) }),
            React.createElement('div', { className: 'snote-due-row' },
              React.createElement('span', { className: 'snote-scope-label' }, 'Schedule'),
              React.createElement('input', { className: 'snote-due-input', type: 'datetime-local', value: dueLocal, onChange: (e) => setDueLocal(e.target.value) }),
              React.createElement('button', { className: 'snote-mini', type: 'button', onClick: () => setDueLocal(quickDue('morning')) }, 'Tomorrow 9am'),
              React.createElement('button', { className: 'snote-mini', type: 'button', onClick: () => setDueLocal(quickDue('hours')) }, 'In 5 hours'),
              dueLocal ? React.createElement('button', { className: 'snote-mini', type: 'button', onClick: () => setDueLocal('') }, 'Clear') : null,
            ),
            dueLocal
              ? React.createElement('div', { className: 'snote-due-row' },
                  React.createElement('span', { className: 'snote-scope-label' }, 'At due time'),
                  React.createElement('select', { className: 'snote-select', value: dueAction, onChange: (e) => setDueAction(e.target.value) },
                    React.createElement('option', { value: 'auto' }, 'Auto-start new session'),
                    React.createElement('option', { value: 'notify' }, 'Notify only'),
                  ),
                  React.createElement('span', { className: 'snote-due-hint' }, 'At due time: ' + (dueAction === 'auto' ? 'auto-start new session' : 'notify') + (preset.trim() ? '(preset: ' + preset.trim() + ')' : '')),
                )
              : null,
            React.createElement('input', { className: 'snote-task-input', value: preset, placeholder: 'Agent preset (optional; blank inherits the source session)', onChange: (e) => setPreset(e.target.value) }),
            React.createElement('label', { className: 'snote-done-check', title: 'Put the opening message in chat without starting inference' },
              React.createElement('input', { type: 'checkbox', checked: noteOnly, disabled: isNewSessionTask, onChange: (e) => setNoteOnly(e.target.checked) }),
              'Note only (no inference)',
            ),
          )
        : null

      // ---- Type selection (new/edit mode) ----
      const kindRow = !isView && !isNewSessionTask
        ? React.createElement('div', { className: 'snote-scope-row' },
            React.createElement('span', { className: 'snote-scope-label' }, 'Type'),
            React.createElement('select', {
              className: 'snote-select', value: kind,
              onChange: (e) => setKind(e.target.value),
            },
              React.createElement('option', { value: 'note' }, 'Note'),
              React.createElement('option', { value: 'task' }, 'Task'),
              React.createElement('option', { value: 'status' }, 'Status (current directory)'),
            ),
          )
        : null

      if (isView) {
        const n = editing.noteObj || {}
        const badge = taskDueBadge(n)
        return React.createElement('div', { className: 'snote-mask', 'data-snote-ui': true, onClick: close },
          React.createElement('div', { className: 'snote-modal', onClick: (e) => { e.stopPropagation() } },
            React.createElement('div', { className: 'snote-modal-title' }, title),
            badge ? React.createElement('div', { className: 'snote-badge ' + badge.cls }, badge.text) : null,
            n.kind === 'task' && (n.next || n.doneWhen)
              ? React.createElement('div', { className: 'snote-view-note' },
                  n.next ? 'Next step: ' + n.next + '\n\n' : '',
                  n.doneWhen ? 'Done when: ' + n.doneWhen : '',
                )
              : null,
            quoteBlock,
            React.createElement('div', { className: 'snote-view-note' }, (editing.text || '').trim() ? editing.text : '(empty)'),
            React.createElement('div', { className: 'snote-modal-actions' },
              React.createElement('button', { className: 'snote-btn snote-btn-danger', onClick: viewDelete }, 'Delete'),
              n.kind === 'task' ? React.createElement('button', { className: 'snote-btn snote-btn-spawn', onClick: () => { close(); spawnTask(n.id) } }, '> Continue in new session') : null,
              React.createElement('button', { className: 'snote-btn snote-btn-send', onClick: viewSend, style: { marginLeft: 'auto' } }, 'Send to composer'),
              React.createElement('button', { className: 'snote-btn', onClick: enterEdit }, 'Edit'),
              React.createElement('button', { className: 'snote-btn snote-btn-primary', onClick: close }, 'Close'),
            ),
          ),
        )
      }

      const showSend = editing.mode === 'edit' && note.trim().length > 0
      return React.createElement('div', { className: 'snote-mask', 'data-snote-ui': true, onClick: close },
        React.createElement('div', { className: 'snote-modal', onClick: (e) => { e.stopPropagation() } },
          React.createElement('div', { className: 'snote-modal-title' }, title),
          kindRow,
          scopeRow,
          titleField,
          quoteBlock,
          React.createElement('textarea', {
            ref: (el) => { areaRef.current = el },
            className: 'snote-input', value: note,
            placeholder: isNewSessionTask ? 'Note text (saved as the session draft)...' : kind === 'status' ? 'What is the current status? One line (update replaces, not appends)...' : kind === 'task' ? 'What needs doing? (the new session will use this as its task)...' : 'Note text... (Cmd/Ctrl+Enter to save)',
            onChange: (e) => setNote(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save() },
          }),
          taskFields,
          React.createElement('div', { className: 'snote-modal-actions' },
            React.createElement('button', { className: 'snote-btn', onClick: cancelEdit }, 'Cancel'),
            editing.mode === 'new'
              ? React.createElement('button', { className: 'snote-btn snote-btn-send', title: 'Send to composer only; do not save or highlight', onClick: sendNewOnly }, 'Send to composer')
              : null,
            showSend
              ? React.createElement('button', { className: 'snote-btn snote-btn-send', onClick: saveAndSend }, 'Send to composer')
              : null,
            React.createElement('button', { className: 'snote-btn snote-btn-primary', onClick: save }, isNewSessionTask ? 'Save as pending session' : 'Save'),
          ),
        ),
      )
    }

    const trunc = (s, n) => (s.length > n ? s.slice(0, n) + '...' : s)
    const shortId = (id) => (id ? id.slice(0, 8) : '?')
    const fmtTime = (iso) => {
      const d = new Date(iso)
      if (isNaN(d.getTime())) return ''
      const p = (v) => (v < 10 ? '0' : '') + v
      return (d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
    }

    const filteredNotes = () => {
      const all = S.notes.slice().sort((a, b) => ((a.createdAt || '') < (b.createdAt || '') ? 1 : -1))
      if (S.filter === 'session' && S.sessionId) return all.filter((n) => n.sessionId === S.sessionId)
      if (S.filter === 'workspace' && S.workspacePath) return all.filter((n) => n.workspacePath === S.workspacePath)
      return all
    }

    const NoteCard = (props) => {
      const n = props.note
      const kind = n.kind || 'note'
      const isCurrent = S.sessionId && n.sessionId === S.sessionId
      const scopeTag = n.sessionId ? (isCurrent ? 'This session' : 'Session ' + shortId(n.sessionId)) : (n.workspacePath ? (n.workspaceTitle || 'Directory') : 'Global')
      const badge = taskDueBadge(n)
      const kindTag = kind === 'status' ? 'Status' : kind === 'task' ? 'Task' : null
      const notifyPending = kind === 'task' && n.firedAt && !n.notifyDismissed && !(n.spawnLog || []).length && !n.done
      const originLostPending = kind === 'task' && n.originLost && n.dueAt && !n.firedAt && n.downgraded
      return React.createElement('div', { className: 'snote-card' + (kind === 'status' ? ' snote-card-status' : '') + (n.done ? ' snote-card-done' : '') },
        React.createElement('div', { className: 'snote-card-meta' },
          kindTag ? React.createElement('span', { className: 'snote-kind-tag' }, kindTag) : null,
          badge ? React.createElement('span', { className: 'snote-badge ' + badge.cls }, badge.text) : null,
          n.originLost ? React.createElement('span', { className: 'snote-badge snote-badge-warn', title: 'Source session deleted; context may be incomplete' }, 'Source deleted') : null,
          n.originArchived ? React.createElement('span', { className: 'snote-badge snote-badge-dim', title: 'Source session archived' }, 'Archived') : null,
          React.createElement('span', { style: { marginLeft: 'auto' } }),
          React.createElement('span', { className: 'snote-card-src', title: n.workspacePath || '' }, scopeTag),
          React.createElement('span', { className: 'snote-card-time' }, fmtTime(n.createdAt)),
        ),
        n.quote ? React.createElement('div', { className: 'snote-card-quote' }, '"' + trunc(n.quote || '', 90) + '"') : null,
        React.createElement('div', { className: 'snote-card-note' }, n.note || '(empty)'),
        kind === 'task' && (n.next || n.doneWhen)
          ? React.createElement('div', { className: 'snote-task-summary' },
              n.next ? React.createElement('div', null, '-> ' + trunc(n.next, 120)) : null,
              n.doneWhen ? React.createElement('div', null, 'Done? ' + trunc(n.doneWhen, 120)) : null,
            )
          : null,
        notifyPending
          ? React.createElement('div', { className: 'snote-alert-row snote-alert-warn' },
              React.createElement('button', { className: 'snote-mini snote-mini-send', onClick: () => spawnTask(n.id, n.noteOnly === true) }, '> Due, start'),
              React.createElement('button', { className: 'snote-mini', onClick: () => ackNote(n.id, 'dismiss') }, 'Dismiss'),
            )
          : null,
        originLostPending
          ? React.createElement('div', { className: 'snote-alert-row snote-alert-warn' },
              React.createElement('span', { className: 'snote-due-hint' }, 'Source session deleted; auto-start downgraded to reminder'),
              React.createElement('button', { className: 'snote-mini snote-mini-send', onClick: () => ackNote(n.id, 'restore-auto') }, 'Run auto as usual'),
              React.createElement('button', { className: 'snote-mini', onClick: () => ackNote(n.id, 'cancel-due') }, 'Cancel schedule'),
            )
          : null,
        kind === 'task' && n.fireState === 'failed'
          ? React.createElement('div', { className: 'snote-alert-row snote-alert-warn' },
              React.createElement('span', { className: 'snote-due-hint' }, 'Last auto-start failed'),
              React.createElement('button', { className: 'snote-mini snote-mini-send', onClick: () => spawnTask(n.id, n.noteOnly === true, n.note) }, 'Retry (manual start)'),
            )
          : null,
        React.createElement('div', { className: 'snote-card-actions' },
          kind === 'task' ? React.createElement('label', { className: 'snote-done-check', title: 'Done checkbox (no scheduled trigger after done)' },
            React.createElement('input', { type: 'checkbox', checked: !!n.done, onChange: (e) => updateTask(n.id, { done: e.target.checked }) }),
            'Done',
          ) : null,
          kind === 'task' ? React.createElement('button', {
            className: 'snote-mini snote-mini-send', title: 'Start a new session from this task (opening message = task + source context)',
            onClick: () => spawnTask(n.id, n.noteOnly === true, n.note),
          }, '> New session') : null,
          kind === 'task' ? React.createElement('button', {
            className: 'snote-mini snote-mini-send', title: 'Start a note-only session: put the opening message in chat without starting inference',
            onClick: () => spawnTask(n.id, true, n.note),
          }, '> Note only') : null,
          isCurrent && n.quote ? React.createElement('button', { className: 'snote-mini', onClick: () => revealNote(n.id) }, 'Locate') : null,
          React.createElement('button', {
            className: 'snote-mini snote-mini-send', title: 'Append to the current session composer',
            onClick: () => sendToComposer(n),
          }, 'Send to composer'),
          React.createElement('button', {
            className: 'snote-mini',
            onClick: () => { S.editing = { mode: 'edit', id: n.id, quote: n.quote, text: n.note, noteObj: n }; emit() },
          }, 'Edit'),
          React.createElement('button', {
            className: 'snote-mini snote-mini-danger',
            onClick: () => { if (window.confirm('Delete this note?')) deleteNote(n.id) },
          }, 'Delete'),
        ),
      )
    }

    const Panel = (props) => {
      useStore()
      const closePanel = props && typeof props.onClose === 'function'
        ? props.onClose
        : () => { S.panelOpen = false; emit() }
      const inTab = !!(props && props.inTab)
      const wsCount = S.workspacePath ? S.notes.filter((n) => n.workspacePath === S.workspacePath).length : 0
      const sCount = S.sessionId ? S.notes.filter((n) => n.sessionId === S.sessionId).length : 0
      const statusNote = S.workspacePath ? S.notes.find((n) => n.kind === 'status' && n.workspacePath === S.workspacePath) : null
      // Status notes live only in the Current row, not the list (replace semantics; list duplication is meaningless).
      const list = filteredNotes().filter((n) => n.kind !== 'status')
      const tab = (key, label) => React.createElement('button', {
        key,
        className: 'snote-tab' + (S.filter === key ? ' snote-tab-active' : ''),
        onClick: () => { S.filter = key; emit() },
      }, label)
      const openManual = () => {
        S.editing = { mode: 'manual', scope: S.filter === 'workspace' ? 'workspace' : S.filter === 'session' ? 'session' : 'global' }
        emit()
      }
      const editStatus = () => {
        if (statusNote) { S.editing = { mode: 'edit', id: statusNote.id, quote: '', text: statusNote.note, noteObj: statusNote }; emit() }
        else if (S.workspacePath) { S.editing = { mode: 'manual', scope: 'workspace', noteObj: { kind: 'status' } }; emit() }
        else showToast('No open directory; cannot set status')
      }
      return React.createElement('div', { className: inTab ? 'snote-tabpane' : 'snote-panel', 'data-snote-ui': true },
        React.createElement('div', { className: 'snote-panel-head' },
          React.createElement('span', { className: 'snote-panel-title' }, 'Session notes'),
          React.createElement('span', { className: 'snote-panel-sub' }, String(S.notes.length) + ' notes'),
          React.createElement('button', {
            className: 'snote-new-btn', title: 'Create note/task/status', onClick: openManual,
          }, '+ New'),
          React.createElement('button', {
            className: 'snote-panel-close', title: 'Close',
            onClick: closePanel,
          }, 'x'),
        ),
        React.createElement('div', { className: 'snote-current' + (statusNote ? '' : ' snote-current-empty'), onClick: editStatus, title: statusNote ? 'Click to edit current status (update replaces)' : 'Click to set the current directory status' },
          React.createElement('span', { className: 'snote-current-label' }, 'Current'),
          React.createElement('span', { className: 'snote-current-text' }, statusNote ? (statusNote.note || '(empty)') : '+ One line describing current progress'),
        ),
        React.createElement('div', { className: 'snote-tabs' },
          tab('all', 'All ' + S.notes.length),
          tab('workspace', S.workspaceTitle ? (S.workspaceTitle + ' ' + wsCount) : 'Current directory'),
          tab('session', 'This session ' + sCount),
        ),
        S.error ? React.createElement('div', { className: 'snote-empty' }, 'Load failed: ' + S.error) : null,
        !S.error && list.length === 0
          ? React.createElement('div', { className: 'snote-empty' },
              S.notes.length === 0 ? 'No notes yet. Select message text and click "Note", or click "+ New" at top right.' : 'No notes for this filter.')
          : null,
        React.createElement('div', { className: 'snote-list' },
          list.map((n) => React.createElement(NoteCard, { key: n.id, note: n })),
        ),
      )
    }

    // ---- right-Sidebar tab (dsh >= 0.1.5, mirrors dsh-files) ----
    let rightbar = null
    const NotesTabBody = (tabProps) => React.createElement(Panel, {
      inTab: true,
      onClose: () => { try { if (rightbar !== null && rightbar.isExpanded()) rightbar.toggleExpanded() } catch (e) {} },
    })

    const OverlayUI = () => {
      const st = useStore()
      React.useEffect(() => { if (!st.loaded && st.error === null) loadNotes() }, [])
      React.useEffect(() => {
        const onKey = (ev) => {
          if (ev.key === 'Escape' && S.editing) { S.editing = null; S.sel = null; emit() }
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [])
      const children = []
      if (st.sel && !st.editing) children.push(React.createElement(SelButton, { key: 'sel', sel: st.sel }))
      if (st.editing) children.push(React.createElement(Editor, { key: (st.editing.mode === 'view' || st.editing.mode === 'edit' ? st.editing.id : st.editing.mode) + (st.editing.mode === 'edit' && st.editing.from === 'view' ? '-edit' : ''), editing: st.editing }))
      if (st.panelOpen) children.push(React.createElement(Panel, { key: 'panel' }))
      if (st.toast) children.push(React.createElement('div', { key: 'toast', className: 'snote-toast' }, st.toast))
      return React.createElement(React.Fragment, null, children)
    }

    const HeaderBtn = (props) => {
      useStore()
      const sid = props.sessionId
      const count = sid ? S.notes.filter((n) => n.sessionId === sid).length : 0
      const duePending = S.notes.filter((n) => n.kind === 'task' && !n.done && n.firedAt && !n.notifyDismissed && !(n.spawnLog || []).length).length
      return React.createElement('button', {
        className: 'snote-header-btn', 'data-snote-ui': true, title: 'Open session notes panel',
        onClick: () => {
          if (rightbar !== null && sid) {
            try { rightbar.openTabIn(sid, 'session-notes') } catch (e) { S.panelOpen = !S.panelOpen; emit() }
            return
          }
          S.panelOpen = !S.panelOpen; emit()
        },
      }, 'Notes' + (count > 0 ? ' - ' + count : '') + (duePending > 0 ? ' due' + duePending : ''))
    }

    const onDocClick = (ev) => {
      const t = ev.target
      if (!t) return
      if (supportsHighlight) {
        const x = ev.clientX
        const y = ev.clientY
        for (let i = 0; i < noteRanges.length; i++) {
          const nr = noteRanges[i]
          if (!rangeAlive(nr)) continue
          let hit = false
          try {
            const rects = nr.range.getClientRects()
            for (let j = 0; j < rects.length; j++) {
              const r = rects[j]
              if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) { hit = true; break }
            }
          } catch (e) {}
          if (hit) { openView(nr.id); return }
        }
        return
      }
      if (!t.closest) return
      const mark = t.closest('mark.snote-mark')
      if (!mark) return
      openView(mark.getAttribute('data-snote-id'))
    }
    if (window.__snoteDocClick) document.removeEventListener('click', window.__snoteDocClick)
    window.__snoteDocClick = onDocClick
    document.addEventListener('click', onDocClick)

    // ---------- styles ----------
    snInsertStyles([
      '::highlight(snote-hl){background-color:rgba(250,204,21,.34);text-decoration:underline;text-decoration-color:rgba(234,160,11,.85);text-decoration-thickness:2px;text-underline-offset:3px}',
      '.snote-mark{background:rgba(250,204,21,.32);color:inherit;border-radius:2px;padding:0 1px;border-bottom:2px solid rgba(234,160,11,.75);cursor:pointer;transition:background .15s}',
      '.snote-mark:hover{background:rgba(250,204,21,.55)}',
      '.snote-flash{animation:snote-flash 1.4s ease}',
      '@keyframes snote-flash{0%,100%{box-shadow:none}25%,60%{box-shadow:0 0 0 4px rgba(250,204,21,.6)}}',
      '.snote-selbtn{position:fixed;z-index:60;transform:translateX(-50%);display:flex;align-items:center;gap:4px;height:30px;padding:0 12px;border-radius:8px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111);font-size:12px;cursor:pointer;box-shadow:var(--dsw-elevation-panel,0 4px 14px rgba(0,0,0,.14))}',
      '.snote-selbtn:hover{background:var(--dsw-alias-bg-layer-1,#fff);filter:brightness(.94)}',
      '.snote-mask{position:fixed;inset:0;z-index:70;background:rgba(0,0,0,.28);display:flex;align-items:center;justify-content:center;padding:24px}',
      '.snote-modal{width:min(560px,92vw);max-height:82vh;overflow:auto;border-radius:12px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));background:var(--dsw-alias-bg-base,#fff);box-shadow:var(--dsw-elevation-prominent,0 12px 40px rgba(0,0,0,.22));padding:16px;display:flex;flex-direction:column;gap:10px}',
      '.snote-modal-title{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary,#111)}',
      '.snote-view-note{font-size:13px;line-height:1.7;color:var(--dsw-alias-label-primary,#111);white-space:pre-wrap;word-break:break-word;background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04));border-radius:8px;padding:12px;max-height:50vh;overflow:auto}',
      '.snote-scope-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.snote-scope-label{font-size:12px;color:var(--dsw-alias-label-secondary,#666)}',
      '.snote-select{font:inherit;font-size:12px;padding:4px 8px;border-radius:8px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.14));background:var(--dsw-alias-bg-layer-1,#fafafa);color:var(--dsw-alias-label-primary,#111);max-width:320px}',
      '.snote-quote{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,#666);background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04));border-radius:8px;padding:8px 10px;max-height:110px;overflow:auto;border-left:3px solid rgba(234,160,11,.6)}',
      '.snote-quote-input{font:inherit;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,#555);background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04));border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.14));border-left:3px solid rgba(234,160,11,.6);border-radius:8px;padding:8px 10px;min-height:54px;resize:vertical;outline:none;width:100%;box-sizing:border-box}',
      '.snote-quote-input:focus{border-color:rgba(234,160,11,.8)}',
      '.snote-input{font:inherit;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-primary,#111);background:var(--dsw-alias-bg-layer-1,#fafafa);border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.14));border-radius:8px;padding:10px;min-height:90px;resize:vertical;outline:none;box-sizing:border-box;width:100%}',
      '.snote-input:focus{border-color:var(--dsw-alias-state-business-primary,#e0a010)}',
      '.snote-modal-actions{display:flex;justify-content:flex-end;align-items:center;gap:8px;flex-wrap:wrap}',
      '.snote-btn{font:inherit;font-size:12px;padding:6px 14px;border-radius:8px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.14));background:var(--dsw-alias-bg-layer-1,#fafafa);color:var(--dsw-alias-label-primary,#111);cursor:pointer}',
      '.snote-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}',
      '.snote-btn-send{color:#b45309;border-color:rgba(234,160,11,.55)}',
      '.snote-btn-send:hover{background:rgba(250,204,21,.18)}',
      '.snote-btn-spawn{color:#0e7490;border-color:rgba(14,116,144,.5)}',
      '.snote-btn-spawn:hover{background:rgba(14,116,144,.08)}',
      '.snote-btn-danger{color:var(--dsw-alias-state-error-primary,#dc2626);border-color:var(--dsw-alias-state-error-primary,#dc2626)}',
      '.snote-btn-danger:hover{background:rgba(220,38,38,.08)}',
      '.snote-btn-primary{background:var(--dsw-alias-state-business-primary,#e0a010);border-color:transparent;color:#fff}',
      '.snote-btn-primary:hover{filter:brightness(1.06)}',
      '.snote-task-fields{display:flex;flex-direction:column;gap:8px;border:.5px dashed var(--dsw-alias-border-l2,rgba(0,0,0,.14));border-radius:10px;padding:10px}',
      '.snote-task-input{font:inherit;font-size:12.5px;color:var(--dsw-alias-label-primary,#111);background:var(--dsw-alias-bg-layer-1,#fafafa);border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.14));border-radius:8px;padding:7px 10px;outline:none;box-sizing:border-box;width:100%}',
      '.snote-task-input:focus{border-color:var(--dsw-alias-state-business-primary,#e0a010)}',
      '.snote-due-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.snote-due-input{font:inherit;font-size:12px;padding:4px 8px;border-radius:8px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.14));background:var(--dsw-alias-bg-layer-1,#fafafa);color:var(--dsw-alias-label-primary,#111)}',
      '.snote-due-hint{font-size:11px;color:var(--dsw-alias-label-tertiary,#999)}',
      '.snote-tabpane{display:flex;flex-direction:column;width:100%;height:100%;min-height:0;background:var(--dsw-alias-bg-base,#fff)}',
      '.snote-panel{position:fixed;top:0;right:0;bottom:0;width:328px;z-index:55;display:flex;flex-direction:column;border-left:.5px solid var(--dsw-alias-border-l3,rgba(0,0,0,.14));border-radius:0;background:var(--dsw-alias-bg-base,#fff);overflow:hidden;animation:snote-slide-in .18s ease}',
      '@keyframes snote-slide-in{from{transform:translateX(26px);opacity:.35}to{transform:none;opacity:1}}',
      '.snote-panel-head{display:flex;align-items:center;gap:8px;padding:12px 12px 8px}',
      '.snote-panel-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#111)}',
      '.snote-panel-sub{font-size:11px;color:var(--dsw-alias-label-tertiary,#999)}',
      '.snote-new-btn{font:inherit;font-size:11px;padding:3px 10px;border-radius:8px;border:.5px solid rgba(234,160,11,.55);background:transparent;color:#b45309;cursor:pointer;white-space:nowrap}',
      '.snote-new-btn:hover{background:rgba(250,204,21,.18)}',
      '.snote-panel-close{margin-left:auto;border:none;background:transparent;color:var(--dsw-alias-label-secondary,#666);font-size:13px;cursor:pointer;padding:4px 6px;border-radius:6px}',
      '.snote-panel-close:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}',
      '.snote-current{display:flex;align-items:center;gap:8px;margin:0 10px 8px;padding:8px 10px;border-radius:10px;background:linear-gradient(90deg,rgba(250,204,21,.14),rgba(250,204,21,.05));border:.5px solid rgba(234,160,11,.35);cursor:pointer}',
      '.snote-current:hover{filter:brightness(.97)}',
      '.snote-current-empty{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.03));border-style:dashed;border-color:var(--dsw-alias-border-l2,rgba(0,0,0,.14))}',
      '.snote-current-label{flex:none;font-size:10.5px;font-weight:600;color:#b45309;border:1px solid rgba(234,160,11,.5);border-radius:999px;padding:1px 7px}',
      '.snote-current-text{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary,#111);white-space:pre-wrap;word-break:break-word;max-height:72px;overflow:hidden}',
      '.snote-tabs{display:flex;gap:4px;padding:0 10px 8px;border-bottom:.5px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08))}',
      '.snote-tab{font:inherit;font-size:11px;padding:4px 9px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));background:transparent;color:var(--dsw-alias-label-secondary,#666);cursor:pointer;white-space:nowrap;max-width:120px;overflow:hidden;text-overflow:ellipsis}',
      '.snote-tab-active{background:var(--dsw-alias-state-business-primary,#e0a010);border-color:transparent;color:#fff;font-weight:600}',
      '.snote-list{flex:1;overflow:auto;padding:10px;display:flex;flex-direction:column;gap:10px}',
      '.snote-card{border:.5px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));border-radius:10px;padding:10px;display:flex;flex-direction:column;gap:6px;background:var(--dsw-alias-bg-layer-1,#fafafa)}',
      '.snote-card:hover{border-color:var(--dsw-alias-border-l2,rgba(0,0,0,.16))}',
      '.snote-card-status{background:linear-gradient(90deg,rgba(250,204,21,.1),transparent)}',
      '.snote-card-done{opacity:.62}',
      '.snote-card-quote{font-size:11px;line-height:1.55;color:var(--dsw-alias-label-secondary,#666);border-left:3px solid rgba(234,160,11,.55);padding-left:8px;max-height:72px;overflow:hidden}',
      '.snote-card-note{font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-primary,#111);white-space:pre-wrap;word-break:break-word}',
      '.snote-card-meta{display:flex;align-items:center;gap:6px;font-size:10.5px;color:var(--dsw-alias-label-tertiary,#999);flex-wrap:wrap}',
      '.snote-card-src{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.snote-card-actions{display:flex;gap:6px;flex-wrap:wrap;align-items:center}',
      '.snote-kind-tag{font-weight:600;color:#b45309}',
      '.snote-badge{flex:none;font-size:10px;padding:1px 7px;border-radius:999px;border:.5px solid transparent;white-space:nowrap}',
      '.snote-badge-info{color:#1d4ed8;background:rgba(59,130,246,.1);border-color:rgba(59,130,246,.35)}',
      '.snote-badge-warn{color:#b45309;background:rgba(250,204,21,.15);border-color:rgba(234,160,11,.45)}',
      '.snote-badge-ok{color:#047857;background:rgba(16,185,129,.1);border-color:rgba(16,185,129,.35)}',
      '.snote-badge-fail{color:#b91c1c;background:rgba(239,68,68,.1);border-color:rgba(239,68,68,.4)}',
      '.snote-badge-dim{color:var(--dsw-alias-label-tertiary,#999);background:rgba(0,0,0,.04);border-color:var(--dsw-alias-border-l1,rgba(0,0,0,.1))}',
      '.snote-task-summary{font-size:11px;line-height:1.6;color:var(--dsw-alias-label-secondary,#666);border-left:2px solid var(--dsw-alias-border-l2,rgba(0,0,0,.14));padding-left:8px}',
      '.snote-alert-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 8px;border-radius:8px;background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04))}',
      '.snote-alert-warn{background:rgba(250,204,21,.12)}',
      '.snote-done-check{display:inline-flex;align-items:center;gap:4px;font-size:11px;color:var(--dsw-alias-label-secondary,#555);cursor:pointer}',
      '.snote-mini{font:inherit;font-size:11px;padding:3px 10px;border-radius:6px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));background:transparent;color:var(--dsw-alias-label-secondary,#555);cursor:pointer;white-space:nowrap}',
      '.snote-mini:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06));color:var(--dsw-alias-label-primary,#111)}',
      '.snote-mini-send{color:#b45309;border-color:rgba(234,160,11,.5)}',
      '.snote-mini-send:hover{background:rgba(250,204,21,.18);color:#b45309}',
      '.snote-mini-danger:hover{color:var(--dsw-alias-state-error-primary,#dc2626);border-color:var(--dsw-alias-state-error-primary,#dc2626)}',
      '.snote-empty{font-size:12px;line-height:1.7;color:var(--dsw-alias-label-tertiary,#999);padding:22px 14px;text-align:center}',
      '.snote-toast{position:fixed;bottom:28px;left:50%;transform:translateX(-50%);z-index:80;max-width:80vw;padding:8px 18px;border-radius:10px;background:rgba(20,20,20,.9);color:#fff;font-size:12.5px;box-shadow:0 6px 20px rgba(0,0,0,.25);white-space:pre-wrap;word-break:break-all}',
      '.snote-header-btn{font:inherit;font-size:12px;padding:4px 10px;border-radius:8px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));background:transparent;color:var(--dsw-alias-label-secondary,#555);cursor:pointer;white-space:nowrap}',
      '.snote-header-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06));color:var(--dsw-alias-label-primary,#111)}',
      '.snote-hero-btn{font:inherit;font-size:12px;padding:4px 10px;border-radius:8px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));background:transparent;color:var(--dsw-alias-label-secondary,#555);cursor:pointer;white-space:nowrap}',
      '.snote-hero-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06));color:var(--dsw-alias-label-primary,#111)}',
    ].join('\n'))

    // ---------- slot registrations ----------
    ctx.effect(() => slots.inject('conversation.composer.dock', () =>
      slots.register(
        { name: 'conversation.composer.dock', id: 'session-notes-anchor', order: 90, label: 'Notes anchor' },
        (props) => React.createElement(Anchor, props),
      ),
    ))

    ctx.effect(() => slots.inject('conversation.hero.options', () =>
      slots.register(
        { name: 'conversation.hero.options', id: 'session-notes-new-session', order: 20, label: 'New session with note' },
        (props) => React.createElement(HeroOption, props),
      ),
    ))

    ctx.effect(() => slots.inject('conversation.session.header.utilities', () =>
      slots.register(
        { name: 'conversation.session.header.utilities', id: 'session-notes-toggle', order: 60, label: 'Notes' },
        (props) => React.createElement(HeaderBtn, props),
      ),
    ))

    ctx.effect(() => slots.inject('shell.overlay', () =>
      slots.register(
        { name: 'shell.overlay', id: 'session-notes-ui', order: 50, label: 'Session notes' },
        () => React.createElement(OverlayUI),
      ),
    ))

    // dsh >= 0.1.5: first-class right-Sidebar tab (mirrors dsh-files). The docked
    // overlay above stays dormant as the fallback when the service is absent.
    ctx.inject(['sidebarRightTabs', 'sidebarRight'], (scope) => {
      rightbar = scope.sidebarRight
      const disposeType = scope.sidebarRightTabs.register({
        id: 'session-notes',
        kind: 'session-notes',
        priority: 'extension',
        title: () => 'Notes',
      })
      const disposeBody = ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
        { name: 'sidebar.right.pane.tab', key: 'session-notes' },
        NotesTabBody,
      ))
      scope.effect(() => () => {
        rightbar = null
        try { disposeBody() } catch (e) {}
        try { disposeType() } catch (e) {}
      }, 'session-notes: rightbar teardown')
    })

    // teardown: highlights, observer, timers, styles, global delegate
    return () => {
      try { if (supportsHighlight) clearApiHighlights(); else clearMarkHighlights() } catch (e) {}
      if (mo) { mo.disconnect(); mo = null }
      container = null
      clearAllTimers()
      if (styleDisposer) { styleDisposer(); styleDisposer = null }
      if (window.__snoteDocClick === onDocClick) {
        document.removeEventListener('click', onDocClick)
        window.__snoteDocClick = null
      }
    }
    }

    module.exports = { inject: ['slots', 'sessions'], apply }
    return module.exports
  },
})
