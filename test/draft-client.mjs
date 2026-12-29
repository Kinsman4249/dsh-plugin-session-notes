// Standalone client test: dsh-session-notes browser half (lib/client.js).
//
// The real lib/client.js is executed inside a synthetic browser-like VM with a
// stubbed window.__ModuleLoader__, a small React hook runner (enough to mount
// the plugin's components and click their buttons), localStorage, fetch, and
// a mock ctx whose sessions.list is a snapshot store shaped like DSH's
// createSnapshotStore (reference-stable snapshots, subscribe/set/update).
//
// Covered: module load + apply with a pre-existing pending record; the
// projected sidebar row; snapshot reference stability; subscribe/set after
// wrapping; settle on host sessionListMetadata blank=false; and the real
// openPendingSession draft seeding reached through the task card's "Note only"
// button.
//
// Run: node --test test/draft-client.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const CLIENT_PATH = join(here, '..', 'lib', 'client.js')
const CLIENT_SOURCE = readFileSync(CLIENT_PATH, 'utf8')
const PENDING_STORE = 'session-notes.pending.v1'

// ---------- snapshot store matching DSH createSnapshotStore semantics ----------
// Reference-stable snapshots: getSnapshot returns the same reference until a
// new value is set; subscribers are notified only when the value changes.
function createSnapshotStore(initial) {
  let state = initial
  const listeners = new Set()
  const notify = () => {
    for (const listener of Array.from(listeners)) {
      try { listener() } catch (err) { console.error(err) }
    }
  }
  return {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: (next) => {
      if (Object.is(next, state)) return
      state = next
      notify()
    },
    update: (updater) => {
      const next = updater(state)
      if (Object.is(next, state)) return
      state = next
      notify()
    },
  }
}

// ---------- tiny React hook runner ----------
// Keeps one instance per mounted component (state/refs/effects survive
// re-renders), runs effects after mount, and lets a component force a
// re-render when its state setter changes a value (useStore's `force`). This
// is what makes the plugin's emit() -> force() -> re-render loop work, so the
// overlay/tab can load notes asynchronously and then expose the task card's
// real buttons.
function createReact() {
  let current = null
  let pendingEffects = []
  let mounted = [] // [{ Component, props, instance }]
  let rerenderScheduled = false

  const React = {
    Fragment: Symbol.for('react.fragment'),
    createElement(type, props, ...children) {
      const normalized = children.length <= 1 ? children[0] : children
      return { type, props: props || {}, children: normalized }
    },
    useState(initial) {
      const inst = current
      const slot = inst.index++
      if (inst.states.length <= slot) {
        inst.states[slot] = typeof initial === 'function' ? initial() : initial
      }
      const setter = (next) => {
        const value = typeof next === 'function' ? next(inst.states[slot]) : next
        if (Object.is(value, inst.states[slot])) return
        inst.states[slot] = value
        scheduleRerender()
      }
      return [inst.states[slot], setter]
    },
    useEffect(fn) {
      pendingEffects.push({ instance: current, fn })
    },
    useRef(initial) {
      const inst = current
      const slot = inst.index++
      if (inst.refs.length <= slot) inst.refs[slot] = { current: initial }
      return inst.refs[slot]
    },
    useCallback(fn) { current.index++; return fn },
    useMemo(fn) { current.index++; return fn() },
  }

  function scheduleRerender() {
    if (rerenderScheduled) return
    rerenderScheduled = true
    // React batches; run once the synchronous handler returns.
    setTimeout(() => { rerenderScheduled = false; rerender() }, 0)
  }

  function renderNode(node) {
    if (node == null || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(renderNode).filter((x) => x != null)
    if (typeof node.type === 'function') {
      const key = node.props && node.props.__instanceKey
      const Component = node.type
      // Find or create the component instance in the mounted table.
      let record = mounted.find((m) => m.Component === Component)
      if (record === undefined) {
        record = { Component, props: node.props || {}, instance: { states: [], refs: [], effects: [], index: 0 } }
        mounted.push(record)
      }
      const prev = current
      current = record.instance
      record.instance.index = 0
      let out
      try { out = Component(node.props) } finally { current = prev }
      return renderNode(out)
    }
    if (node.type === React.Fragment) return renderNode(node.children)
    const el = { type: node.type, props: node.props, children: [] }
    const child = renderNode(node.children)
    el.children = child == null ? [] : (Array.isArray(child) ? child : [child])
    return el
  }

  function flushEffects() {
    const toRun = pendingEffects.slice()
    pendingEffects = []
    for (const item of toRun) {
      const cleanup = item.fn()
      if (typeof cleanup === 'function') item.instance.effects.push(cleanup)
    }
  }

  function renderMounted() {
    let tree = null
    for (const record of mounted) {
      tree = renderNode({ type: record.Component, props: record.props })
    }
    return tree
  }

  function rerender() {
    flushEffects()
    return renderMounted()
  }

  // Mount a component: render, run effects, then render again so state/emit
  // updates triggered by effects (e.g. loadNotes) land.
  function mount(Component, props = {}) {
    mounted = []
    pendingEffects = []
    renderNode({ type: Component, props })
    flushEffects()
    return renderMounted()
  }

  function rerenderNow() { return rerender() }

  function walk(node, fn) {
    if (node == null || typeof node === 'string') return
    fn(node)
    for (const child of node.children || []) walk(child, fn)
  }

  function findAll(root, predicate) {
    const found = []
    walk(root, (node) => { if (predicate(node)) found.push(node) })
    return found
  }

  function textOf(node) {
    if (node == null) return ''
    if (typeof node === 'string') return node
    return (node.children || []).map(textOf).join('')
  }

  function click(node) {
    const onClick = node && node.props && node.props.onClick
    if (typeof onClick !== 'function') throw new Error('element has no onClick')
    return onClick({ target: node, currentTarget: node, preventDefault() {}, stopPropagation() {} })
  }

  return { React, mount, rerender: rerenderNow, render: renderNode, walk, findAll, textOf, click }
}

// ---------- browser-like VM environment ----------
function makeBrowser({ storageSeed = {}, fetchNotes = [], failDraftWrites = false } = {}) {
  const data = new Map(Object.entries(storageSeed))
  const localStorage = {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => {
      // Simulate a browser where the conversation draft store cannot persist,
      // so the plugin's open path must seed the composer through setDraft.
      if (failDraftWrites && key.startsWith('dsh.conversation.')) throw new Error('storage full')
      data.set(key, String(value))
    },
    removeItem: (key) => { data.delete(key) },
    clear: () => { data.clear() },
  }
  const registrations = []
  const timers = new Set()
  let nextTimer = 1
  // Timers are fake: the plugin schedules snTimeout/snInterval calls, and the
  // tests drive async completion through real microtask/timer ticks.
  const fakeSetTimeout = () => { const id = nextTimer++; timers.add(id); return id }
  const fakeClearTimeout = (id) => { timers.delete(id) }
  const fakeSetInterval = () => { const id = nextTimer++; timers.add(id); return id }
  const fakeClearInterval = (id) => { timers.delete(id) }
  const docListeners = new Map()

  const makeElement = (tag) => ({
    tagName: String(tag).toUpperCase(),
    nodeType: 1,
    nodeValue: null,
    parentNode: null,
    children: [],
    dataset: {},
    style: {},
    textContent: '',
    appendChild(child) { child.parentNode = this; this.children.push(child); return child },
    remove() {
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this)
      this.parentNode = null
    },
    setAttribute() {},
    getAttribute() { return null },
    hasAttribute() { return false },
    closest() { return null },
    querySelectorAll() { return [] },
    querySelector() { return null },
  })

  const window = {
    __ModuleLoader__: { load: (registration) => registrations.push(registration) },
    getSelection: () => null,
    getComputedStyle: () => ({ overflowY: 'visible' }),
    requestAnimationFrame: (fn) => { try { fn(0) } catch {} return 1 },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    confirm: () => true,
    innerWidth: 1024,
  }
  const document = {
    body: makeElement('body'),
    documentElement: makeElement('html'),
    head: makeElement('head'),
    createElement: (tag) => makeElement(tag),
    createRange: () => ({ startContainer: null, getClientRects: () => [] }),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener: (type, fn) => docListeners.get(type)?.delete(fn),
  }
  class MutationObserver {
    observe() {}
    disconnect() {}
  }
  const fetchCalls = []
  const fetch = async (url, init) => {
    fetchCalls.push({ url, init })
    if (url.endsWith('/list')) return { json: async () => ({ ok: true, notes: fetchNotes }) }
    if (url.endsWith('/add')) {
      return { json: async () => ({ ok: true, note: { id: 'note-added', kind: 'task', note: 'x', workspacePath: '/tmp/proj', workspaceTitle: 'proj', createdAt: Date.now(), updatedAt: Date.now() } }) }
    }
    return { json: async () => ({ ok: true }) }
  }

  // Every name the plugin reads must live in the VM global. Timers are fake;
  // the plugin's two snInterval timers are released by the apply() disposer.
  const sandbox = {
    window, document, localStorage, fetch, MutationObserver, console,
    setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout,
    setInterval: fakeSetInterval, clearInterval: fakeClearInterval,
    Date, Math, JSON, Array, Object, Set, Map, Boolean, String, Number,
    Promise, Error, TypeError, RegExp, URL, URLSearchParams, AbortController,
    AbortSignal, encodeURIComponent, decodeURIComponent, isNaN, parseInt,
    parseFloat, Infinity, NaN, undefined,
  }
  sandbox.globalThis = sandbox
  sandbox.self = sandbox
  const vmContext = vm.createContext(sandbox)
  return { vmContext, window, document, localStorage, registrations, timers, fetchCalls }
}

// Load the real factory from lib/client.js and materialize its exports.
function loadPlugin(browser) {
  vm.runInContext(CLIENT_SOURCE, browser.vmContext, { filename: CLIENT_PATH })
  assert.equal(browser.registrations.length, 1, 'client.js must call __ModuleLoader__.load exactly once')
  const registration = browser.registrations[0]
  assert.equal(registration.id, '@Kinsman4249/dsh-session-notes')
  assert.equal(typeof registration.factory, 'function')
  const reactRunner = createReact()
  browser.vmContext.__react = reactRunner.React
  const requireFn = (specifier) => {
    if (specifier === 'react') return reactRunner.React
    throw new Error('unexpected require: ' + specifier)
  }
  const exports = registration.factory(requireFn)
  return { exports, reactRunner }
}

// ---------- mock ctx shaped after the real DSH services ----------
function makeMockCtx({ browser, pendingRecord, workspaceId = 'ws-1', withWorkspaceMembership = true, createdSessionId = 'sess-new' }) {
  const localStorage = browser.localStorage
  const sessionList = createSnapshotStore({
    ids: ['sess-existing', ...(pendingRecord ? [pendingRecord.sessionId] : [])],
    byId: {
      'sess-existing': {
        id: 'sess-existing', title: 'Existing task', displayTitle: 'Existing task',
        cwd: '/tmp/proj', running: false, blank: false, updatedAt: 1000,
        retainedBy: { mainView: 1 }, origin: 'root',
      },
      ...(pendingRecord ? {
        [pendingRecord.sessionId]: {
          id: pendingRecord.sessionId, title: pendingRecord.name, displayTitle: pendingRecord.name,
          cwd: '/tmp/proj', running: false, blank: true, updatedAt: pendingRecord.createdAt,
          retainedBy: {}, origin: 'root',
        },
      } : {}),
    },
    phase: 'ready',
    projectionsBySession: {},
  })
  const workspaceList = createSnapshotStore({
    items: [{
      workspaceId,
      title: 'proj',
      path: '/tmp/proj',
      sessionIds: withWorkspaceMembership ? ['sess-existing', ...(pendingRecord ? [pendingRecord.sessionId] : [])] : ['sess-existing'],
    }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    phase: 'ready',
    state: 'idle',
    error: null,
  })

  // Per-session input shell: the real shell exposes state.getSnapshot() and
  // actions.setDraft/persistDraft. persistDraft writes the conversation store.
  const shells = new Map()
  const shellFor = (id) => {
    if (!shells.has(id)) {
      const record = { draft: '', persisted: false, setDraftCalls: 0, persistDraftCalls: 0 }
      const state = createSnapshotStore({ draft: '' })
      const actions = {
        setDraft: (text) => {
          record.draft = String(text)
          record.setDraftCalls++
          state.set({ draft: record.draft })
        },
        persistDraft: () => {
          record.persisted = true
          record.persistDraftCalls++
          localStorage.setItem('dsh.conversation.' + id, JSON.stringify({ draft: record.draft }))
        },
      }
      shells.set(id, { state, actions, record })
    }
    return shells.get(id)
  }
  const scopeFor = (id) => ({
    sessionId: id,
    get: (name) => name === 'conversation' ? {
      input: { for: (scope) => shellFor(scope.sessionId) },
    } : undefined,
  })

  // Session bindings carry projections.faceOf('sessionListMetadata') whose
  // snapshot the test controls (undefined until the host publishes metadata).
  const sessionBindings = new Map()
  const bindingFor = (id) => {
    if (!sessionBindings.has(id)) {
      const metadataStore = createSnapshotStore(undefined)
      sessionBindings.set(id, {
        sessionId: id,
        session: {
          rename: async (name) => {
            sessionList.update((state) => {
              const row = state.byId[id]
              if (!row) return state
              return { ...state, byId: { ...state.byId, [id]: { ...row, title: name, displayTitle: name } } }
            })
            return { ok: true, value: { title: name, seq: 1 } }
          },
          projections: {
            faceOf: (key) => key === 'sessionListMetadata' ? metadataStore : createSnapshotStore(undefined),
          },
        },
        metadataStore,
      })
    }
    return sessionBindings.get(id)
  }

  const calls = { create: [], open: [], openSession: [], using: [], binding: [], scope: [] }

  const sessions = {
    list: sessionList,
    create: async (opts = {}) => {
      calls.create.push(opts)
      const id = createdSessionId
      const now = Date.now()
      sessionList.update((state) => {
        if (state.byId[id]) return state
        return {
          ...state,
          ids: [...state.ids, id],
          byId: {
            ...state.byId,
            [id]: { id, title: undefined, displayTitle: id, cwd: opts.cwd, running: false, blank: true, updatedAt: now, retainedBy: {}, origin: 'root' },
          },
        }
      })
      if (withWorkspaceMembership && opts.workspaceId) {
        workspaceList.update((state) => ({
          ...state,
          items: state.items.map((w) => w.workspaceId === opts.workspaceId && !w.sessionIds.includes(id)
            ? { ...w, sessionIds: [...w.sessionIds, id] } : w),
        }))
      }
      return id
    },
    using: async (id, options, operation) => {
      calls.using.push({ id, options })
      const binding = bindingFor(id)
      const reference = { sessionId: id, binding }
      return await operation(reference)
    },
    binding: (id) => {
      calls.binding.push(id)
      return bindingFor(id)
    },
    scope: (id) => {
      calls.scope.push(id)
      return scopeFor(id)
    },
    open: (id) => { calls.open.push(id) },
  }

  const workspaces = {
    list: workspaceList,
    environments: createSnapshotStore([]),
    unavailableDirectories: createSnapshotStore(new Set()),
  }
  const uiWorkspace = {
    openSession: (id) => { calls.openSession.push(id) },
  }

  // Capture slot registrations so tests can mount the plugin's real
  // components through the same factories the host renderer calls.
  const slotRegistrations = []
  const slots = {
    inject: (_name, callback) => { const d = callback(); return typeof d === 'function' ? d : () => {} },
    register: (options, component) => {
      slotRegistrations.push({ name: options.name, options, component })
      return () => {}
    },
  }
  // Right-sidebar tab service used by the plugin's ctx.inject(['sidebarRightTabs', 'sidebarRight']).
  const rightbarTabs = []
  const sidebarRightTabs = { register: (definition) => { rightbarTabs.push(definition); return () => {} } }
  const sidebarRight = { isExpanded: () => false, toggleExpanded: () => {}, openTabIn: () => {} }

  const disposers = []
  const ctx = {
    slots,
    sessions,
    workspaces,
    get: (name) => name === 'workspaces' ? workspaces : name === 'uiWorkspace' ? uiWorkspace : undefined,
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (deps, callback) => {
      const scope = {
        sidebarRightTabs: deps.includes('sidebarRightTabs') ? sidebarRightTabs : undefined,
        sidebarRight: deps.includes('sidebarRight') ? sidebarRight : undefined,
        effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      }
      const d = callback(scope)
      if (typeof d === 'function') disposers.push(d)
    },
    on: () => () => {},
  }
  return {
    ctx, sessionList, workspaceList, sessions, workspaces, uiWorkspace, shells, shellFor,
    bindingFor, calls, slotRegistrations, rightbarTabs,
    dispose: () => { for (const d of disposers) { try { d() } catch {} } },
  }
}

// Pending record fixture used by most tests.
function pendingFixture(overrides = {}) {
  return {
    sessionId: 'sess-pending',
    name: 'My note title',
    text: 'Write the draft',
    createdAt: 5000,
    workspaceId: 'ws-1',
    ...overrides,
  }
}

function seedPending(browser, record) {
  browser.localStorage.setItem(PENDING_STORE, JSON.stringify({ [record.sessionId]: record }))
}

// Wait for async handlers (microtasks + a short real timer tick).
const settle = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------- tests ----------

test('module loads and apply(ctx) runs with a pre-existing pending record', () => {
  const record = pendingFixture()
  const browser = makeBrowser()
  const { exports } = loadPlugin(browser)
  assert.equal(typeof exports.apply, 'function')
  // Cross-realm array: compare element-wise, not with deepStrictEqual.
  assert.equal(exports.inject.length, 2)
  assert.equal(exports.inject[0], 'slots')
  assert.equal(exports.inject[1], 'sessions')

  const mocks = makeMockCtx({ browser, pendingRecord: record })
  seedPending(browser, record)
  assert.doesNotThrow(() => exports.apply(mocks.ctx))
  // Pending record survived apply in localStorage.
  const stored = JSON.parse(browser.localStorage.getItem(PENDING_STORE))
  assert.deepEqual(stored[record.sessionId], record)
  mocks.dispose()
})

test('getSnapshot projects the pending row and leaves original rows untouched', () => {
  const record = pendingFixture()
  const browser = makeBrowser()
  const { exports } = loadPlugin(browser)
  const mocks = makeMockCtx({ browser, pendingRecord: record })
  seedPending(browser, record)
  exports.apply(mocks.ctx)

  const snap = mocks.sessionList.getSnapshot()
  assert.ok(snap.ids.includes('sess-existing'), 'original row id remains')
  assert.ok(snap.ids.includes(record.sessionId), 'pending id remains')
  assert.deepEqual(snap.byId['sess-existing'], {
    id: 'sess-existing', title: 'Existing task', displayTitle: 'Existing task',
    cwd: '/tmp/proj', running: false, blank: false, updatedAt: 1000,
    retainedBy: { mainView: 1 }, origin: 'root',
  }, 'original row is unmodified')
  const projected = snap.byId[record.sessionId]
  assert.equal(projected.blank, false)
  assert.equal(projected.title, record.name)
  assert.equal(projected.displayTitle, record.name)
  assert.equal(projected.cwd, '')
  assert.equal(projected.id, record.sessionId)
  mocks.dispose()
})

test('getSnapshot returns a stable reference when nothing changed', () => {
  const record = pendingFixture()
  const browser = makeBrowser()
  const { exports } = loadPlugin(browser)
  const mocks = makeMockCtx({ browser, pendingRecord: record })
  seedPending(browser, record)
  exports.apply(mocks.ctx)

  const first = mocks.sessionList.getSnapshot()
  const second = mocks.sessionList.getSnapshot()
  const third = mocks.sessionList.getSnapshot()
  assert.equal(first, second, 'same reference across repeated reads')
  assert.equal(second, third, 'same reference across repeated reads')
  mocks.dispose()
})

test('subscribe/set still work after the list is wrapped', () => {
  const record = pendingFixture()
  const browser = makeBrowser()
  const { exports } = loadPlugin(browser)
  const mocks = makeMockCtx({ browser, pendingRecord: record })
  seedPending(browser, record)
  exports.apply(mocks.ctx)

  let notifications = 0
  const unsubscribe = mocks.sessionList.subscribe(() => { notifications += 1 })
  const before = mocks.sessionList.getSnapshot()
  // set() a new snapshot with an extra ordinary row; the wrapper must reflect it.
  mocks.sessionList.set({
    ...before,
    ids: [...before.ids, 'sess-added'],
    byId: {
      ...before.byId,
      'sess-added': { id: 'sess-added', title: 'Added', displayTitle: 'Added', cwd: '/tmp/proj', running: false, blank: false, updatedAt: 9000, retainedBy: {}, origin: 'root' },
    },
  })
  assert.ok(notifications >= 1, 'subscriber notified by set()')
  const after = mocks.sessionList.getSnapshot()
  assert.ok(after.ids.includes('sess-added'), 'new row visible through wrapped getSnapshot')
  assert.equal(after.byId['sess-added'].title, 'Added', 'new row content preserved')
  assert.equal(after.byId[record.sessionId].blank, false, 'pending projection still applied after set')
  unsubscribe()
  // unsubscribe must stop notifications
  const count = notifications
  mocks.sessionList.set({ ...after, ids: [...after.ids, 'sess-2'] })
  assert.equal(notifications, count, 'unsubscribed listener is not called')
  mocks.dispose()
})

test('a settle triggered by set() does not recurse through the plugin subscriber', async () => {
  // Regression: the plugin settles inside sessions.list.subscribe and then
  // refreshes the list view. If that refresh calls set() synchronously inside
  // the same subscriber notification, zustand notifies again and recurses.
  // The mock store notifies listeners immediately (like zustand), so a
  // re-entrant set() would blow the stack or loop. Bound the notification
  // count and confirm it terminates.
  const record = pendingFixture()
  const browser = makeBrowser()
  const { exports } = loadPlugin(browser)
  const mocks = makeMockCtx({ browser, pendingRecord: record })
  seedPending(browser, record)
  exports.apply(mocks.ctx)

  let notifications = 0
  mocks.sessionList.subscribe(() => { notifications += 1 })
  mocks.bindingFor(record.sessionId).metadataStore.set({ blank: false })
  const snap = mocks.sessionList.getSnapshot()
  mocks.sessionList.set({ ...snap })
  await settle(30)

  assert.ok(notifications >= 1, 'list change notified')
  assert.ok(notifications < 20, 'no recursive notification loop (got ' + notifications + ')')
  assert.equal(mocks.sessionList.getSnapshot().byId[record.sessionId].blank, true, 'settled row restored')
  assert.equal(JSON.parse(browser.localStorage.getItem(PENDING_STORE) || '{}')[record.sessionId], undefined, 'pending removed')
  mocks.dispose()
})

test('host sessionListMetadata blank=false settles and removes the pending record', async () => {
  const record = pendingFixture()
  const browser = makeBrowser()
  const { exports } = loadPlugin(browser)
  const mocks = makeMockCtx({ browser, pendingRecord: record })
  seedPending(browser, record)
  exports.apply(mocks.ctx)

  assert.equal(mocks.sessionList.getSnapshot().byId[record.sessionId].blank, false, 'projected before settle')
  assert.deepEqual(JSON.parse(browser.localStorage.getItem(PENDING_STORE))[record.sessionId], record, 'pending record present before settle')

  // The host publishes sessionListMetadata blank=false for the session, then
  // the list changes (as the real list does after a prompt/turn).
  mocks.bindingFor(record.sessionId).metadataStore.set({ blank: false })
  const snap = mocks.sessionList.getSnapshot()
  mocks.sessionList.set({ ...snap })
  await settle()

  const storedAfter = JSON.parse(browser.localStorage.getItem(PENDING_STORE) || '{}')
  assert.equal(storedAfter[record.sessionId], undefined, 'pending record removed from storage')
  const row = mocks.sessionList.getSnapshot().byId[record.sessionId]
  assert.equal(row.blank, true, 'row returns to original blank state')
  assert.equal(row.title, record.name, 'title returns to original (unprojected) row title')
  assert.equal(row.cwd, '/tmp/proj', 'cwd returns to original row value')
  mocks.dispose()
})

test('Note only click stores the draft, creates/opens the session and projects its row', async () => {
  const taskText = 'Draft body for the task'
  const taskTitle = 'Pending task title'
  const notes = [{
    id: 'task-1',
    kind: 'task',
    note: taskText,
    title: taskTitle,
    workspacePath: '/tmp/proj',
    workspaceTitle: 'proj',
    noteOnly: true,
    done: false,
    createdAt: '2026-12-29T00:00:00.000Z',
    updatedAt: '2026-12-29T00:00:00.000Z',
    sessionId: '',
  }]
  const browser = makeBrowser({ fetchNotes: notes })
  const { exports, reactRunner } = loadPlugin(browser)
  const mocks = makeMockCtx({ browser, pendingRecord: undefined, createdSessionId: 'sess-created' })
  exports.apply(mocks.ctx)

  // The plugin registers the Notes tab body into sidebar.right.pane.tab. Its
  // Panel loads notes asynchronously (fetch /list) and emits when they land,
  // which re-renders the mounted component so the task card appears.
  const tab = mocks.slotRegistrations.find((r) => r.name === 'sidebar.right.pane.tab')
  assert.ok(tab, 'plugin registered its sidebar.right.pane.tab body')
  assert.ok(mocks.rightbarTabs.some((d) => d.id === 'session-notes'), 'plugin registered its right-sidebar tab type')

  // Mount the overlay (its effect calls loadNotes) and then the tab body.
  const overlay = mocks.slotRegistrations.find((r) => r.name === 'shell.overlay')
  assert.ok(overlay, 'plugin registered its shell.overlay')
  reactRunner.mount(overlay.component, {})
  await settle(30)
  reactRunner.mount(tab.component, {})
  await settle(30)

  let noteOnly = []
  for (let attempt = 0; attempt < 20 && noteOnly.length === 0; attempt++) {
    await settle(10)
    noteOnly = reactRunner.findAll(reactRunner.rerender(), (n) => n.props && typeof n.props.onClick === 'function'
      && n.type === 'button' && reactRunner.textOf(n).trim() === '> Note only')
  }
  assert.equal(noteOnly.length, 1, 'the task card exposes its Note only button')

  // Click the plugin's real button: spawnTask -> createPendingSession ->
  // openPendingSession. The async chain settles on microtasks/timers.
  reactRunner.click(noteOnly[0])
  await settle(60)

  assert.equal(mocks.calls.create.length, 1, 'sessions.create called once')
  assert.equal(mocks.calls.create[0].workspaceId, 'ws-1', 'sessions.create received the workspace id')

  // Pending record stored and draft persisted for the composer to restore.
  const stored = JSON.parse(browser.localStorage.getItem(PENDING_STORE) || '{}')
  assert.ok(stored['sess-created'], 'pending record stored for the created session')
  assert.equal(stored['sess-created'].name, taskTitle)
  assert.equal(stored['sess-created'].text, taskText)
  assert.equal(stored['sess-created'].workspaceId, 'ws-1')
  assert.equal(stored['sess-created'].workspacePath, '/tmp/proj')
  assert.equal(JSON.parse(browser.localStorage.getItem('dsh.conversation.sess-created')).draft, taskText, 'draft stored for the composer')

  assert.ok(mocks.calls.openSession.includes('sess-created'), 'uiWorkspace.openSession called')
  // The host finalize call attaches the session to its workspace and appends
  // the cancelled first turn (draft looks like a normal conversation).
  const finalizeCalls = browser.fetchCalls.filter((c) => c.url.endsWith('/draft-finalize'))
  assert.equal(finalizeCalls.length, 1, 'host draft-finalize called once')
  const finBody = JSON.parse(finalizeCalls[0].init.body)
  assert.equal(finBody.sessionId, 'sess-created')
  assert.equal(finBody.workspacePath, '/tmp/proj')
  assert.equal(finBody.title, taskTitle)

  // The projected row is visible immediately.
  const row = mocks.sessionList.getSnapshot().byId['sess-created']
  assert.equal(row.blank, false)
  assert.equal(row.title, taskTitle)
  assert.equal(row.displayTitle, taskTitle)
  assert.equal(row.cwd, '')
  mocks.dispose()
})

test('when the draft store cannot persist, openPendingSession seeds the draft via shell setDraft/persistDraft', async () => {
  const taskText = 'Draft that must go through the shell'
  const taskTitle = 'Shell seeded title'
  const notes = [{
    id: 'task-2', kind: 'task', note: taskText, title: taskTitle,
    workspacePath: '/tmp/proj', workspaceTitle: 'proj', noteOnly: true, done: false,
    createdAt: '2026-12-29T00:00:00.000Z', updatedAt: '2026-12-29T00:00:00.000Z', sessionId: '',
  }]
  // With conversation draft writes unavailable, createPendingSession's
  // rememberDraft cannot store the text, so activeDraft sees an empty draft
  // and openPendingSession must call actions.setDraft + persistDraft.
  const browser = makeBrowser({ fetchNotes: notes, failDraftWrites: true })
  const { exports, reactRunner } = loadPlugin(browser)
  const mocks = makeMockCtx({ browser, pendingRecord: undefined, createdSessionId: 'sess-shell' })
  exports.apply(mocks.ctx)

  const tab = mocks.slotRegistrations.find((r) => r.name === 'sidebar.right.pane.tab')
  const overlay = mocks.slotRegistrations.find((r) => r.name === 'shell.overlay')
  assert.ok(tab && overlay, 'plugin registered its tab body and overlay')
  reactRunner.mount(overlay.component, {})
  await settle(30)
  reactRunner.mount(tab.component, {})
  await settle(30)

  let noteOnly = []
  for (let attempt = 0; attempt < 20 && noteOnly.length === 0; attempt++) {
    await settle(10)
    noteOnly = reactRunner.findAll(reactRunner.rerender(), (n) => n.props && typeof n.props.onClick === 'function'
      && n.type === 'button' && reactRunner.textOf(n).trim() === '> Note only')
  }
  assert.equal(noteOnly.length, 1, 'the task card exposes its Note only button')

  reactRunner.click(noteOnly[0])
  await settle(60)

  assert.equal(mocks.calls.create.length, 1, 'sessions.create called once')
  assert.ok(mocks.calls.openSession.includes('sess-shell'), 'uiWorkspace.openSession called')
  // The composer shell received the draft through its actions, not only via storage.
  const shell = mocks.shellFor('sess-shell')
  assert.equal(shell.record.draft, taskText, 'actions.setDraft received the draft')
  assert.ok(shell.record.setDraftCalls >= 1, 'setDraft invoked')
  assert.equal(shell.state.getSnapshot().draft, taskText, 'shell state carries the draft')
  assert.equal(shell.record.persisted, true, 'actions.persistDraft ran')
  assert.ok(shell.record.persistDraftCalls >= 1, 'persistDraft invoked')
  mocks.dispose()
})
