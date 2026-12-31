# Session Notes

Session Notes lets you highlight text in a conversation and attach sticky notes to it, keep task and status notes, and turn a note into a new Session. This repo is the Kinsman4249 fork of `iptton-ai/dsh-plugin-session-notes`.

The fork adds note-only draft Sessions: a note-only task creates a Session in the workspace the note was made under, titled with the Session title, with the note kept as an editable composer draft and no inference until you send it. The draft Session appears in the sidebar like other conversations and its header shows the Notes button right away.

Package name: `@Kinsman4249/dsh-session-notes` (upstream package `dsh-session-notes`).

## Credits and upstream

- Original plugin: [iptton-ai/dsh-plugin-session-notes](https://github.com/iptton-ai/dsh-plugin-session-notes) by [iptton-ai](https://github.com/iptton-ai), MIT licensed. This fork is pinned at upstream commit `5653b70` (upstream package version 1.0.1).
- Draft-to-sidebar mechanism adapted from [nvjaasouid/dsh-pending-session](https://github.com/nvjaasouid/dsh-pending-session) by [nvjaasouid](https://github.com/nvjaasouid), MIT licensed. Only the draft projection behavior was adapted; the upstream plugin's delete-session feature is intentionally not included.
- Fork maintained by Kinsman4249 / Ethan Antonio.

The [LICENSE](LICENSE) keeps the upstream copyright notice, adds the fork copyright, and credits the dsh-pending-session portion.

## Changes in this fork

- Package renamed to `@Kinsman4249/dsh-session-notes`; bundle row, client module id, metadata, and README install/package references updated.
- README rewritten English-only in direct practical voice.
- Added icon.svg and wired icon metadata and exports.
- Local fork changes: note-only task-note option; English resident UI/host strings; legacy `src/client.js` timer inject migrated to `std:timer` for DSH 0.4; runtime client injects only `slots`/`sessions` with native timers.
- Note-only draft Sessions: saving a note-only task creates a real Session under the note's workspace, renames it to the dialog title, records a cancelled first turn (no model call) so the Session lists like other conversations, and keeps the note text as the composer draft. Existing pending drafts are moved under their note's workspace.
- Fixed the crash when enabling the plugin: the draft projection called `sessions.list.set` synchronously from inside its own list subscriber, which recursed without bound and hid the session list and Notes UI. Added client draft tests and host draft-finalize smoke coverage.
- Release history and tags are in [CHANGELOG.md](CHANGELOG.md).

## Pinning for cybersecurity

This repo pins upstream fork [iptton-ai/dsh-plugin-session-notes](https://github.com/iptton-ai/dsh-plugin-session-notes) at commit `5653b70` for cybersecurity reasons. The automated tooling chain checks downloaded upstream code to prevent upstream attacks, and the local repo keeps the reviewed upstream version fixed. Local fork changes on top of the pinned upstream are listed under Changes in this fork.

## DSH compatibility

Tested DeepSeek Harness versions and the release/branch to use for each:

| DSH version | Release/branch to use | Verification notes |
|---|---|---|
| `0.4.0-rc.2` | `main`, release `v1.3.1` (package `1.3.1`) | macOS desktop 2026-12-29: syntax checks + host smoke test + 8 draft-client tests pass; live `/session-notes/api/list` HTTP 200; row active |
| `0.4.0-rc.1` | `main`, release `v1.2.5` (package `1.0.2`) | Smoke test passed; live `/session-notes/api/list` returns 200 |
| `0.3.0-rc.5` | `main`, release `v1.2.5` (package `1.0.2`) | Smoke test passed; runtime client works on both DSH 0.3 and 0.4 |

## What the plugin does

- Highlight any sentence in a conversation and attach a sticky note; click a highlight to view or edit the note.
- Keep notes in a right-side panel, filterable by All, current workspace, or current Session.
- Persist notes as JSON at `~/.dsh/storages/session-notes/notes.json`.
- Send notes back to the composer.
- Status notes: one active status per workspace, update replaces; shown as the Current line atop the panel.
- Task notes: next step, done-when condition, done checkbox, and an optional schedule (`dueAt`) that auto-spawns a Session or only notifies.
- Task notes can spawn a new Session with an opening message assembled from the task and source context.
- Note-only mode: a task can open a draft Session without inference (see below).

## Note-only draft Sessions

In the task note editor, the `Note only (no inference)` checkbox stores `noteOnly: true` on the note. The task card also has a `> Note only` action that forces note-only mode for that spawn.

The New Session row gets a `New session with note` button next to the workspace/preset controls. Clicking it opens the task editor with `Note only` checked and a `Session title` field. Clicking `Save as pending session` stores the task note and immediately creates a draft Session.

### How a draft is saved

1. The note is saved as a task note with `noteOnly: true` and `title` (the Session title entered in the dialog).
2. A Session is created under the workspace the note was made in. The workspace is resolved from the note's `workspacePath`, then the current Session's workspace membership, then the workspace title, and the Session is attached to it. Notes with no workspace (global notes) stay in Ungrouped.
3. The Session is renamed to the dialog title, and the host appends a cancelled first turn: `turn/start` followed by `turn/end` with reason `aborted` (user). No model call runs. Because the Session is no longer blank, it lists in the sidebar like other conversations and its header chrome, including the Notes button, is visible immediately. The chat shows `Stopped` for that cancelled turn.
4. The note text is not posted as a chat message. It is stored as the composer draft (`dsh.conversation.<sessionId>` in localStorage) so you can edit it and send it when ready. The sidebar row shows the dialog title while the draft is pending.
5. The Session opens immediately with the draft in its composer.

### Pending draft state

- Pending drafts are kept in localStorage under `session-notes.pending.v1` as `{sessionId, name, text, createdAt, workspaceId, workspacePath}`.
- While a draft is pending, the client projects the blank Session row as a non-blank row (title from the dialog, no cwd) so it is visible under its workspace immediately. The projection keeps the original row so it can be restored when the pending record is removed.
- A pending draft settles (its record is removed) once the host marks the Session non-blank. The row then lists as a normal conversation.
- Stale pending records (older than 2 minutes with no matching Session row) are swept at startup. Older pending drafts are matched to their note by text and moved under that note's workspace.

### Host behavior and API

- `POST /add` and `POST /update` store `noteOnly` and `title`.
- `POST /spawn` accepts `{ id, noteOnly, title }`. Note-only spawn without a title appends the opening message as a visible `user/message` with `surfaceOp: 'append'` and records the cancelled first turn, without calling `sessionController.prompt()`. Note-only spawn with a title renames the Session through the `sessionTitle` service and records the cancelled first turn.
- `POST /draft-finalize` accepts `{ sessionId, title, workspacePath }`: attaches the Session to the workspace (`workspaceRegistry.resolveByPath` + `attachSession`), renames it through `sessionTitle`, and appends the cancelled first turn. It is idempotent: a Session that already has a `turn/start`, a matching user title, or workspace membership is not changed again.
- Scheduled auto-spawn uses the note's stored `noteOnly` flag.

## Install

### Direct from GitHub (no clone needed)

- DSH UI: Plugins -> Add plugin -> Git repository, paste `https://github.com/Kinsman4249/dsh-plugin-session-notes.git`.
- CLI: `dsh plugin --profile <profile> add git+https://github.com/Kinsman4249/dsh-plugin-session-notes.git`.

### From a local clone

```bash
git clone https://github.com/Kinsman4249/dsh-plugin-session-notes.git <path-to-repo>
dsh plugin --profile <profile> add <path-to-repo>
```

Or install the absolute repo path through `plugin_manager` `install_bundle` while DSH runs. Restart DSH after install so the browser bundle is picked up.

## Development and tests

```bash
node --check lib/index.js
node --check lib/client.js
node --test test/smoke-host.mjs
node --test test/draft-client.mjs
```

- `test/smoke-host.mjs` drives the host route handler, including the draft finalize path (workspace attach, cancelled turn, rename, idempotency).
- `test/draft-client.mjs` loads the real client bundle in a VM and covers the pending projection, stable snapshot references, the recursion regression, settle, the `> Note only` click path, and composer draft seeding.
