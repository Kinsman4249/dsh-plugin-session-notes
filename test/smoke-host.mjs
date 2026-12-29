// Smoke test: dsh-session-notes resident host (lib/index.js)
// Drives the real route handler with mock ctx/webServer/sessionController/workspaceRegistry,
// verifying the core paths in docs/design-working-loop.md.
// Run: node test/smoke-host.mjs
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'snote-smoke-'))
process.env.DSH_HOME = home
const storeFile = join(home, 'storages', 'session-notes', 'notes.json')

const mod = await import('../lib/index.js')

// ---------- mock services ----------
const calls = { create: [], prompt: [], page: 0 }
let mockList = { items: [] }
const tailEvents = [] // seq asc; injected per phase
// dsh 0.1.5 contract: prompt/page services call signal.throwIfAborted() first (bare call) -
// host calls must pass the second AbortSignal arg. The mock reproduces this contract; a missing arg fails.
const requireSignal = (args) => {
  if (!(args[1] instanceof AbortSignal)) {
    throw new TypeError("cannot read properties of undefined (reading 'throwIfAborted')")
  }
}
const mockController = {
  async create(req) {
    calls.create.push(req)
    return { sessionId: 'sess-' + (calls.create.length), agentPreset: req.agentPreset }
  },
  async prompt(...args) { requireSignal(args); calls.prompt.push(args[0]); return { accepted: true } },
  async list() { return mockList },
  async page(...args) {
    requireSignal(args)
    calls.page++
    return { records: tailEvents.map((event) => ({ type: 'event', event })), hasMore: false }
  },
}
const mockRegistry = {
  archivedSessionIds: [],
  async resolveByPath(path) { return path ? { id: 'ws-' + path.slice(0, 8), path } : undefined },
}

let route = null
let disposers = []
const mkCtx = () => ({
  webServer: { register: (r) => { route = r; return () => { route = null } } },
  get: (name) => name === 'sessionController' ? mockController
    : name === 'workspaceRegistry' ? mockRegistry : undefined,
  effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
})

// ---------- HTTP helpers (drive route.handler directly) ----------
const ROOT = '/session-notes/api'
const resOf = () => {
  const r = { status: 0, body: '', writeHead(s, h) { this.status = s }, end(b) { this.body = b } }
  return r
}
const GET = async (path) => {
  const res = resOf()
  await route.handler({ method: 'GET', url: ROOT + path, headers: {} }, res)
  return JSON.parse(res.body)
}
const POST = async (path, body, headers) => {
  const res = resOf()
  const payload = JSON.stringify(body || {})
  const req = {
    method: 'POST', url: ROOT + path,
    headers: Object.assign({ 'sec-fetch-site': 'same-origin' }, headers || {}),
    on: (ev, cb) => {
      if (ev === 'data') cb(Buffer.from(payload))
      if (ev === 'end') cb()
    },
  }
  await route.handler(req, res)
  return JSON.parse(res.body)
}

const readStore = () => { try { return JSON.parse(readFileSync(storeFile, 'utf8')) } catch { return [] } }
const setStore = (notes) => {
  mkdirSync(join(home, 'storages', 'session-notes'), { recursive: true })
  writeFileSync(storeFile, JSON.stringify(notes, null, 2))
}

let failed = 0
const ok = (cond, name) => { console.log((cond ? '  OK ' : '  FAIL ') + name); if (!cond) failed++ }
const section = (s) => console.log('\n== ' + s + ' ==')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const disposeAll = () => { disposers.forEach((d) => { try { d() } catch {} }); disposers = [] }

// ========== Phase 1: status note replace + task create (no schedule) + manual spawn ==========
section('P1 status note + task CRUD + manual spawn')
{
  const ctx = mkCtx()
  mod.apply(ctx)
  await sleep(250) // boot pass

  // Inject session tail events first (three-layer capture at add and digest at spawn read them)
  tailEvents.length = 0
  tailEvents.push(
    { type: 'tool/result', seq: 1, time: Date.now() - 60_000, data: { content: [{ type: 'text', text: 'noise' }] } },
    { type: 'user/message', seq: 2, time: Date.now() - 50_000, data: { source: { kind: 'inject' }, content: [{ type: 'text', text: 'synthetic injection should be skipped' }] } },
    { type: 'user/message', seq: 3, time: Date.now() - 40_000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Help me see why X fails' }] } },
    { type: 'assistant/message', seq: 4, time: Date.now() - 30_000, data: { content: [{ type: 'text', text: 'Conclusion: cache layer goes after fs-service' }] } },
  )

  let r = await POST('/status-set', { workspacePath: '/tmp/proj', workspaceTitle: 'proj', text: 'status v1' })
  ok(r.ok && r.note.kind === 'status', 'status-set create')
  r = await POST('/status-set', { workspacePath: '/tmp/proj', text: 'status v2 (replace)' })
  ok(r.ok && r.note.note === 'status v2 (replace)', 'status-set replace text')
  const st = readStore().filter((n) => n.kind === 'status')
  ok(st.length === 1 && st[0].note === 'status v2 (replace)', 'one status per workspace')

  r = await POST('/add', {
    sessionId: 'origin-1', workspacePath: '/tmp/proj', quote: 'Put the cache layer after fs-service',
    note: 'Verify the cache layer plan', kind: 'task', next: 'Run smoke test', doneWhen: 'Tests all green',
  })
  ok(r.ok && r.note.kind === 'task' && r.note.origin.sessionId === 'origin-1', 'task create + origin record')
  ok(r.note.excerpt && r.note.excerpt.intent === 'Help me see why X fails', 'three-layer capture: intent')
  ok(r.note.excerpt && r.note.excerpt.containing.includes('cache layer'), 'three-layer capture: containing')

  // Manual spawn: opening structure + 8K cap + spawnLog + clear dueAt
  const taskNote = readStore().find((n) => n.kind === 'task')
  r = await POST('/spawn', { id: taskNote.id })
  ok(r.ok && r.sessionId === 'sess-1', 'manual spawn returns sessionId')
  const opened = calls.create[0]
  ok(opened && !!opened.workspaceId, 'create carries workspaceId (resolved from workspacePath)')
  ok(calls.prompt.length === 1, 'prompt called once')
  const opening = calls.prompt[0].content[0].text
  ok(opening.includes('[Note task] Verify the cache layer plan'), 'opening: task header')
  ok(opening.includes('Next step: Run smoke test') && opening.includes('Done when: Tests all green'), 'opening: next/doneWhen')
  ok(opening.includes('Highlighted text') && opening.includes('The question at the time'), 'opening: three-layer capture')
  ok(opening.includes('[user] Help me see why X fails'), 'opening: digest includes real user message')
  ok(!opening.includes('synthetic injection should be skipped') && !opening.includes('noise'), 'digest filters injection/tool noise')
  ok(opening.includes('Current workspace status') && opening.includes('status v2 (replace)'), 'opening: status snapshot')
  ok(opening.includes('restate the task'), 'opening: starting instruction (restate)')
  ok(opening.length <= 8000, 'opening <= 8000 chars (actual ' + opening.length + ')')
  const after = readStore().find((n) => n.id === taskNote.id)
  ok(after.spawnLog.length === 1 && after.spawnLog[0].sessionId === 'sess-1', 'spawnLog filled')
  ok(!after.dueAt, 'manual spawn clears dueAt')

  const listRes = await GET('/list')
  ok(listRes.ok && listRes.notes.length >= 2, '/list works')
  disposeAll()
}

// ========== Phase 2: boot catch-up (auto) + one-shot latch ==========
section('P2 schedule: auto catch-up + latch')
{
  const duePast = new Date(Date.now() - 120_000).toISOString()
  setStore([{
    id: 'task-auto', kind: 'task', note: 'auto-run at due time', next: '', doneWhen: '',
    done: false, dueAt: duePast, dueAction: 'auto', preset: '',
    sessionId: '', workspacePath: '/tmp/proj', workspaceTitle: 'proj', quote: '',
    origin: { sessionId: 'origin-2', createdAt: new Date(Date.now() - 60_000).toISOString() },
    createdAt: duePast, updatedAt: duePast,
  }])
  const n0 = calls.create.length
  const p0 = calls.prompt.length
  mockList = { items: [{ sessionId: 'origin-2', cwd: '/tmp/proj' }] } // source session alive; no downgrade
  const ctx = mkCtx()
  mod.apply(ctx)
  await sleep(250)
  const t = readStore().find((x) => x.id === 'task-auto')
  ok(calls.create.length === n0 + 1, 'overdue auto task spawns at boot')
  ok(t.firedAt && t.fireState === 'fired', 'latch + fireState=fired')
  ok(!t.originLost, 'alive source not misjudged deleted')
  ok((t.spawnLog || []).length === 1 && t.spawnLog[0].auto === true, 'spawnLog.auto=true')
  ok(calls.prompt.length === p0 + 1 && calls.prompt[p0].mode === 'queue', 'prompt mode=queue')
  disposeAll()
}

// ========== Phase 3: notify only badges; done does not trigger ==========
section('P3 notify and done semantics')
{
  const duePast = new Date(Date.now() - 60_000).toISOString()
  setStore([
    { id: 'task-notify', kind: 'task', note: 'due reminder', done: false, dueAt: duePast, dueAction: 'notify', preset: '', quote: '', workspacePath: '/tmp/proj', origin: { sessionId: '', createdAt: duePast }, createdAt: duePast, updatedAt: duePast },
    { id: 'task-done', kind: 'task', note: 'done should not trigger', done: true, dueAt: duePast, dueAction: 'auto', preset: '', quote: '', workspacePath: '/tmp/proj', origin: { sessionId: '', createdAt: duePast }, createdAt: duePast, updatedAt: duePast },
  ])
  const n0 = calls.create.length
  const ctx = mkCtx()
  mod.apply(ctx)
  await sleep(250)
  const tn = readStore().find((x) => x.id === 'task-notify')
  const td = readStore().find((x) => x.id === 'task-done')
  ok(calls.create.length === n0, 'notify and done do not open sessions')
  ok(tn.firedAt && !(tn.spawnLog || []).length, 'notify only latches firedAt')
  ok(!td.firedAt, 'done task does not even latch')
  const r = await POST('/ack', { id: 'task-notify', action: 'dismiss' })
  ok(r.ok && r.note.notifyDismissed === true, 'ack dismiss')
  disposeAll()
}

// ========== Phase 4: source session delete detection + downgrade + restore ==========
section('P4 detection downgrade')
{
  const dueFuture = new Date(Date.now() + 3600_000).toISOString()
  setStore([{
    id: 'task-los', kind: 'task', note: 'source session will be deleted', done: false,
    dueAt: dueFuture, dueAction: 'auto', preset: '', quote: '', workspacePath: '/tmp/proj',
    origin: { sessionId: 'ghost-1', createdAt: dueFuture }, createdAt: dueFuture, updatedAt: dueFuture,
  }])
  mockList = { items: [{ sessionId: 'other', cwd: '/other' }] } // ghost-1 is not in the list -> deleted
  const ctx = mkCtx()
  mod.apply(ctx)
  await sleep(250)
  const t = readStore().find((x) => x.id === 'task-los')
  ok(t.originLost && t.downgraded === true, 'source gone -> originLost + auto downgrade')
  let r = await POST('/ack', { id: 'task-los', action: 'restore-auto' })
  ok(r.note.downgraded === false && r.note.dueAction === 'auto', 'ack restore-auto')
  r = await POST('/ack', { id: 'task-los', action: 'cancel-due' })
  ok(!r.note.dueAt && !r.note.firedAt, 'ack cancel-due clears schedule')
  disposeAll()
}

// ========== Phase 5: crash recovery creating leftover ==========
section('P5 crash recovery')
{
  setStore([{
    id: 'task-crash', kind: 'task', note: 'crashed while creating', done: false,
    dueAt: new Date(Date.now() - 60_000).toISOString(), dueAction: 'auto', preset: '', quote: '',
    workspacePath: '/tmp/proj', firedAt: new Date(Date.now() - 30_000).toISOString(), fireState: 'creating',
    spawnLog: [], origin: { sessionId: '', createdAt: new Date().toISOString() },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }])
  const n0 = calls.create.length
  const ctx = mkCtx()
  mod.apply(ctx)
  await sleep(250)
  const t = readStore().find((x) => x.id === 'task-crash')
  ok(t.fireState === 'failed', 'creating leftover -> failed (miss rather than duplicate)')
  ok(calls.create.length === n0, 'recovery does not auto-open')
  disposeAll()
}

// ========== Phase 6: same-origin gate + out-of-bounds path ==========
section('P6 same-origin gate')
{
  const ctx = mkCtx()
  mod.apply(ctx)
  await sleep(150)
  const r = await POST('/add', { note: 'x' }, { 'sec-fetch-site': 'cross-site' })
  ok(r.ok === false, 'cross-origin write rejected')
  disposeAll()
}

// ========== Phase 7: draft finalize (workspace attach + cancelled first turn) ==========
section('P7 draft finalize')
{
  const draftSession = {
    events: [{ type: 'session/title', data: { title: 'old', source: { kind: 'user' } } }],
    snapshotEvents() { return this.events },
    append(type, data) { this.events.push({ type, data }); return { type, data } },
  }
  const attachCalls = []
  const wsObj = {
    id: 'ws-draft',
    sessionIds: [],
    async attachSession(id) { attachCalls.push(id); this.sessionIds.push(id) },
  }
  const registry = {
    archivedSessionIds: [],
    async resolveByPath(path) { return path === '/tmp/proj' ? wsObj : undefined },
  }
  const titles = {
    renameCalls: [],
    rename(session, title) {
      this.renameCalls.push([session, title])
      session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
      return { title, eventSeq: 1 }
    },
  }
  const sessionsSvc = { get: (id) => id === 'sess-draft' ? draftSession : undefined, flush: async () => {} }
  const ctx = mkCtx()
  const baseGet = ctx.get
  ctx.get = (name) => name === 'sessions' ? sessionsSvc : name === 'sessionTitle' ? titles
    : name === 'workspaceRegistry' ? registry : baseGet(name)
  mod.apply(ctx)
  await sleep(150)
  let r = await POST('/draft-finalize', { sessionId: 'sess-draft', title: 'My draft', workspacePath: '/tmp/proj' })
  ok(r.ok && r.workspaceId === 'ws-draft', 'draft-finalize returns workspace id')
  ok(attachCalls.length === 1 && attachCalls[0] === 'sess-draft', 'session attached to workspace')
  ok(draftSession.events.some((e) => e.type === 'turn/start' && e.data.turn === 1), 'turn/start appended')
  ok(draftSession.events.some((e) => e.type === 'turn/end' && e.data.turn === 1 && e.data.reason.kind === 'aborted'), 'turn/end aborted appended')
  ok(titles.renameCalls.length === 1 && titles.renameCalls[0][1] === 'My draft', 'title renamed via sessionTitle')
  r = await POST('/draft-finalize', { sessionId: 'sess-draft', title: 'My draft', workspacePath: '/tmp/proj' })
  ok(draftSession.events.filter((e) => e.type === 'turn/start').length === 1, 'second finalize does not duplicate turn')
  ok(attachCalls.length === 1, 'second finalize does not attach twice')
  ok(titles.renameCalls.length === 1, 'second finalize does not rename twice')
  disposeAll()
}

console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED'))
rmSync(home, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
