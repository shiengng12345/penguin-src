What Penguin 2.0.1 left on a Mac, as its code wrote it:

- `CLAUDE.md`, `AGENTS.md`, `settings.json`: what it wrote into the AI clients' own files (the guidance block in
  ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md, the Claude Code hooks in ~/.claude/settings.json beside the user's own),
  byte for byte.
- `user-data-files.txt`: files of user data a 2.0.1 install keeps under ~/.penguin (evidence notes, API-doc previews,
  its old store). The upgrade must never move or delete them.
- `mcp-log-tools-goldens.json`: what the 2.0.1 MCP server answered — its tools/list, and a fixed sequence of calls to
  the 7 SLS log tools (tests/helpers/mcp-log-scenarios.mjs) in two home states: no knowledge.db, and an empty one made
  by 2.0.1's own store code. Times, ids and the temporary HOME are placeholders. Recorded by running the 2.0.1 server
  (commit d4f5ec72, built in a copy) with that helper; never edit it by hand.
  tests/mcp-log-tools-parity.test.mjs compares this build with it; each difference is a named rule there, with its
  reason.
- `evidence-note-2.0.1.md`: the evidence note 2.0.1 wrote in that run, byte for byte. The parity test re-captures the
  same row over it. 2.0.1's evidence hash also covered a gap of its retired lookup, so the first re-capture after the
  upgrade is an update (no repeated observation; id, status and first sighting kept) and the next one a duplicate.

The upgrade-cleanup tests (src-tauri/src/penguin_cli_tests.rs) start from these files and check that only Penguin's
marked entries come out and that no user file is touched. They name the retired feature on purpose: the no-marker scan
allows this folder only.
