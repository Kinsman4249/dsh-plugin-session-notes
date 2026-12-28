# Changelog

## [Unreleased]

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
