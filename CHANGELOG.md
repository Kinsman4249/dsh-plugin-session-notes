# Changelog

## [Unreleased]

## [1.4.0] - 2026-12-31

### Changed

- Local package version now tracks release tags (1.3.1 for v1.3.1); release workflow validates and stamps npm plugin versions.

## [1.3.1] - 2026-12-29

### Changed

- Regression-tested on DSH 0.4.0-rc.2 macOS desktop on 2026-12-29 and added the rc.2 row to the README DSH compatibility table.

## [1.3.0] - 2026-12-29

### Added

- Note-only draft Sessions: saving a note-only task (New session with note editor or the task card's `> Note only` action) creates a Session under the note's workspace, renames it to the dialog title, and appends a cancelled first turn (`turn/start` + `turn/end` aborted user, no model call) so the Session lists like other conversations with the Notes button visible immediately. The note text stays as the composer draft (`dsh.conversation.<sessionId>`); pending drafts are tracked in `session-notes.pending.v1`.
- Host `POST /session-notes/api/draft-finalize` `{sessionId, title, workspacePath}`: attaches the Session to its workspace (`workspaceRegistry.resolveByPath` + `attachSession`), renames via `sessionTitle`, and appends the cancelled first turn (idempotent).
- `test/draft-client.mjs` (8 client draft tests) and host smoke coverage for draft-finalize.
- Credits: LICENSE now keeps the upstream iptton-ai copyright and credits nvjaasouid/dsh-pending-session for the adapted draft projection; README and package.json contributors updated.

### Changed

- README, AGENTS.md, package.json description, locale descriptions, and the design doc describe the note-only draft behavior (workspace grouping, cancelled first turn, composer draft, Notes button in drafts).
- Pending drafts left from earlier versions are matched to their note by text and moved under that note's workspace; stale records are swept.

### Fixed

- Enabling the plugin no longer wipes the session list or Notes UI: the draft projection no longer calls `sessions.list.set` synchronously from inside its own list subscriber (unbounded recursion), restores original rows on settle, and gives synthetic pending rows the fields DSH dereferences.
- Host note-only spawn with a title used a non-existent `session.rename`; it now renames through the `sessionTitle` service. Host note-only spawn paths also record the cancelled first turn.

## [1.2.6] - 2026-12-28

## [1.2.5] - 2026-12-27

## [1.2.4] - 2026-12-27

### Changed

- Updated LICENSE copyright holder and package.json author to Kinsman4249/Ethan Antonio while preserving upstream attribution.

## [1.2.3] - 2026-12-27

### Changed

- Added a `## Pinning for cybersecurity` note to README.md explaining that upstream fork iptton-ai/dsh-plugin-session-notes commit 5653b70 is pinned for cybersecurity reasons and the automated tooling chain checks downloaded upstream code.
- Genericized README install directions with direct GitHub and local-clone options using `<profile>` and `<path-to-repo>` placeholders.

## [1.2.2] - 2026-12-27

### Changed

- Changed README.md upstream attribution to a clickable link to iptton-ai/dsh-plugin-session-notes.

## [1.2.1] - 2026-12-27

### Changed

- Added a `## DSH compatibility` table to README.md mapping tested DSH versions to release/branch and verification notes.

## [1.2.0] - 2026-12-27

### Added

- Added a "Changes in this fork" section to README.md highlighting the package rename, English-only rewrite, icon addition, local fork changes, and release history.
- Added template scaffolding: `.github/workflows/release.yml` (bundles `.tar.gz` and `.zip` release assets), `lint-ascii.yml`, issue templates, PR template, `.gitattributes`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, and `SECURITY.md`.

## [1.1.0] - 2026-12-27

### Changed

- Renamed the package to `@Kinsman4249/dsh-session-notes`; updated the bundle row, client module id, package metadata, and README install and package references.
- Rewrote README.md in English-only direct voice.

### Added

- Added icon.svg and wired icon metadata and exports.

## [1.0.2] - 2026-12-27

### Changed

- Migrated the legacy `src/client.js` timer inject from `timer` to `std:timer`
  for DSH 0.4. The runtime `lib/client.js` already injects only
  `slots`/`sessions` and uses native timers, so its behavior is unchanged.
- Verified the host smoke test passes (`ALL PASS`) and `lib/index.js`/`lib/client.js`
  syntax checks pass on 0.4.0-rc.1.
- The host's `workspaceRegistry.resolveByPath` and `archivedSessionIds` calls
  remain present in DSH 0.4.0-rc.1's workspace registry.
- Verified on DSH 0.4.0-rc.1: the live `/session-notes/api/list` route returns
  HTTP 200 with `{ ok: true, notes: [] }` on a throwaway Host.

## [1.0.2-local.1] - 2026-12-25

### Added

- Created the Kinsman4249 fork at upstream commit `5653b70`, upstream package
  version 1.0.1.
- Consolidated the local changes at version 1.0.2: task-note `noteOnly`
  option, English resident UI/host strings, and smoke-test assertions.
