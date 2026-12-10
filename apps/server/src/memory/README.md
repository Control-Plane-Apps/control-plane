# Memory Ledger

Nick's decisions, preferences, corrections, facts and designs: one Markdown file per memory in a git repo at `<stateDir>/memory` (`~/.t3/userdata/memory` in production, `~/.t3/dev/memory` in dev).

- `schema.ts`: file format, a superset of Claude Code auto-memory (`name`, `description`, `metadata.type`).
- `ledgerReader.ts`: read side, safe from any process (`listCurrent`, `readIndex`, `recall`, `listInbox`).
- `ledgerWriter.ts`: the single writer per machine. One commit per change, supersede moves the old file to `archive/` in the same commit, secrets scrubbed first, rollback on failure.
- `writePolicy.ts`: Nick's own words (quote found in a user message of the thread) save as `current`; everything else goes to `inbox/`.
- `MemoryLedger.ts`: the server service. MCP tools live in `../mcp/toolkits/memory/`.

## Hooks for week 4

- Morning brief Keep or Drop: `pendingProposals(root)`, then `MemoryLedger.keepProposal` / `dropProposal`. Neither is an MCP tool: only Nick decides.
- Nightly proposals: call `LedgerWriter.record` with `status: "proposed"` (or `memory_record` with `origin: "agent"`).
- Weekly memory doctor: `listCurrent` with `issues` for unparseable files, `renderIndex` overflow for an index over budget, `listArchive` for history, `reindex()` after hand edits.
