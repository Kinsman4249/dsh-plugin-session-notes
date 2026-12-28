# Session Notes

Session Notes lets you highlight text in a conversation and attach sticky notes to it. This repo is the Kinsman4249 fork of `iptton-ai/dsh-plugin-session-notes`, with one local addition: task notes can start a new Session in note-only mode. The opening message is appended to the Session log as a visible `user/message` without starting a turn, so no model request runs until someone prompts in that Session. The resident UI strings, host messages, and generated opening message are English.

Upstream: [iptton-ai/dsh-plugin-session-notes](https://github.com/iptton-ai/dsh-plugin-session-notes).

Package name: `@Kinsman4249/dsh-session-notes` (upstream package `dsh-session-notes`).

## Changes in this fork

- Package renamed to `@Kinsman4249/dsh-session-notes`; bundle row, client module id, metadata, and README install/package references updated.
- README rewritten English-only in direct practical voice.
- Added icon.svg and wired icon metadata and exports.
- Local fork changes: note-only task-note option; English resident UI/host strings; legacy `src/client.js` timer inject migrated to `std:timer` for DSH 0.4; runtime client injects only `slots`/`sessions` with native timers.
- Release history and tags are in [CHANGELOG.md](CHANGELOG.md).

## Pinning for cybersecurity

This repo pins upstream fork [iptton-ai/dsh-plugin-session-notes](https://github.com/iptton-ai/dsh-plugin-session-notes) at commit `5653b70` for cybersecurity reasons. The automated tooling chain checks downloaded upstream code to prevent upstream attacks, and the local repo keeps the reviewed upstream version fixed. Local fork changes on top of the pinned upstream are listed under Changes in this fork.

## DSH compatibility

Tested DeepSeek Harness versions and the release/branch to use for each:

| DSH version | Release/branch to use | Verification notes |
|---|---|---|
| `0.4.0-rc.1` | `main`, release `v1.2.5` (package `1.0.2`) | Smoke test passed; live `/session-notes/api/list` returns 200 |
| `0.3.0-rc.5` | `main`, release `v1.2.5` (package `1.0.2`) | Smoke test passed; runtime client works on both DSH 0.3 and 0.4 |

## What the plugin does

- Highlight any sentence in a conversation and attach a sticky note.
- Keep notes in a right-side panel, filterable by current workspace or Session.
- Persist notes as JSON at `~/.dsh/storages/session-notes/notes.json`.
- Send notes back to the composer.
- Task notes can spawn a new Session with an opening message assembled from the task and source context.

## Local note-only option

In the task note editor, the `Note only (no inference)` checkbox stores `noteOnly: true` on the note. The task card also has a `Note only` action that forces note-only mode for that spawn.

The New Session row also gets a `New session with note` button next to the workspace/preset controls. Clicking it opens the task editor with `Note only` checked; saving creates the task note and immediately spawns a note-only Session. The opening message is in chat with no inference until a prompt.

Host behavior in `lib/index.js`:

- `POST /add` and `POST /update` store `noteOnly`.
- `POST /spawn` accepts `{ id, noteOnly }`.
- Scheduled auto-spawn uses the note's stored `noteOnly` flag.
- In note-only mode the host appends a `user/message` with `surfaceOp: 'append'` and flushes it, but does not call `sessionController.prompt()`. No turn starts.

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
