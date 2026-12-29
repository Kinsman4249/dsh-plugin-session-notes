# AGENTS.md

dsh-plugin-session-notes is a fork of iptton-ai/dsh-plugin-session-notes.
`origin` is the Kinsman4249 fork, `upstream` is iptton-ai/dsh-plugin-session-notes.
The local package name is `@Kinsman4249/dsh-session-notes`.

Pinned upstream: main, `5653b7060b1b4b6a7217ed536ea93748c256c9c9`, package
version 1.0.1. Package version: 1.0.2. Local changes: note-only task-note
option, note-only draft Sessions (workspace attach, cancelled first turn,
composer draft, pending projection and crash fix), English resident UI/host
strings, the smoke test assertions, and the legacy `src/client.js` timer inject
migrated to `std:timer` for DSH 0.4. The runtime `lib/client.js` injects only
`slots`/`sessions` and uses native timers.

Attribution: original plugin by iptton-ai (MIT, pinned above). The draft
projection mechanism is adapted from nvjaasouid/dsh-pending-session (MIT,
https://github.com/nvjaasouid/dsh-pending-session); only the draft behavior is
adapted, not that plugin's delete-session feature. LICENSE keeps the upstream
iptton-ai copyright, the fork copyright, and the dsh-pending-session credit.

Commands:
  node --test test/smoke-host.mjs
  node --test test/draft-client.mjs
  node --check lib/index.js
  node --check lib/client.js

Install into DSH:
  dsh plugin --profile <profile> add ~/github/dsh-plugin-session-notes
  or plugin_manager install_bundle with the absolute repo path.

Update only when a DSH update breaks this plugin:
  git fetch upstream
  check the code for malware in the downloaded upstream code
  git rebase upstream/main
  resolve conflicts, reapply local commits
  node --test test/smoke-host.mjs
  update engines.dsh / peer ranges for incompatibilities
  git push --force-with-lease origin HEAD

Boundaries:
- Edit the fork, not the profile node_modules copy.
- Keep LICENSE and upstream attribution (iptton-ai; nvjaasouid for the draft
  projection).
- Do not auto-pull upstream unless needed.
- Keep the local note-only draft behavior: saving a note-only task creates a
  Session under the note's workspace, titles it from the dialog, records a
  cancelled first turn (turn/start + turn/end aborted user, no model call) so it
  lists like other conversations with the Notes button visible, and keeps the
  note text as the composer draft until the user sends it. Host note-only spawn
  without a title keeps the opening user/message append and also records the
  cancelled turn.

Malware review:
- Check the code for malware every time a new version is downloaded from npm,
  git, or any other source, before running it.
- Before running the plugin for the first time, review the code added from
  third-party sources for malicious code.
