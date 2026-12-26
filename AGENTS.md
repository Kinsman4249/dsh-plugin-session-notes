# AGENTS.md

dsh-plugin-session-notes is a fork of iptton-ai/dsh-plugin-session-notes.
`origin` is the Kinsman4249 fork, `upstream` is iptton-ai/dsh-plugin-session-notes.

Pinned upstream: main, `5653b7060b1b4b6a7217ed536ea93748c256c9c9`, package
version 1.0.1. Local version: 1.0.2. Local changes: note-only task-note option,
English resident UI/host strings, and the smoke test assertions.

Commands:
  node --test test/smoke-host.mjs
  node --check lib/index.js
  node --check lib/client.js

Install into DSH:
  dsh plugin --profile <profile> add ~/github/dsh-plugin-session-notes
  or plugin_manager install_bundle with the absolute repo path.

Update only when a DSH update breaks this plugin:
  git fetch upstream
  git rebase upstream/main
  resolve conflicts, reapply local commits
  node --test test/smoke-host.mjs
  update engines.dsh / peer ranges for incompatibilities
  git push --force-with-lease origin HEAD

Boundaries:
- Edit the fork, not the profile node_modules copy.
- Keep LICENSE and upstream attribution.
- Do not auto-pull upstream unless needed.
- Keep the local note-only behavior: task notes can spawn a Session with an
  opening user/message and no turn until a prompt.
