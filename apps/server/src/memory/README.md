# Memory Ledger

Nick's decisions, preferences, corrections, facts and designs: one Markdown file per memory in a git repo at `<stateDir>/memory` (`~/.t3/userdata/memory` in production, `~/.t3/dev/memory` in dev).

- `schema.ts`: file format, a superset of Claude Code auto-memory (`name`, `description`, `metadata.type`).
- `ledgerReader.ts`: read side, safe from any process (`listCurrent`, `readIndex`, `recall`, `listInbox`).
- `ledgerWriter.ts`: the single writer per machine, behind the lock in `writerLock.ts`. One commit per change, supersede moves the old file to `archive/` in the same commit, secrets scrubbed first, rollback on failure.
- `writePolicy.ts`: Nick's own words (quote found in a user message of the thread) save as `current`; everything else goes to `inbox/`.
- `MemoryLedger.ts`: the server service. MCP tools live in `../mcp/toolkits/memory/`.

## Hooks for week 4

- Keep or Drop: Nick uses Settings > Memory inbox (`server.memoryInbox` RPC, `memoryInbox.ts`); the Assistant overview and the brief show "N memories waiting" (`memoryInbox` in `cp_assistant_overview`). Agents use `memory_inbox`, `memory_accept` and `memory_drop`: accept needs Nick's exact words; drop needs them too, except the thread that proposed a memory may drop it as an exact duplicate of a current one (`duplicate_of`, checked inside the writer lock).
- Keep leaves the id, source and recorded_by and adds `decided_by`, `decided_on` and `decision_quote`. Drop moves the file to `dropped/<scope>/<id>.md` with `status: dropped`, `drop_reason` and `duplicate_of`, in one commit. Nothing is deleted.
- Nightly proposals: call `LedgerWriter.record` with `status: "proposed"` (or `memory_record` with `origin: "agent"`).
- Weekly memory doctor: `listCurrent` with `issues` for unparseable files, `renderIndex` overflow for an index over budget, `listArchive` for history, `reindex()` after hand edits.

## Sync across machines

Each machine keeps its own ledger and its own single writer. `MemoryLedgerSync.ts` runs on every server: every 10 minutes it does a round with each machine this one has linked, over the existing reach link (`memory.sync` op). It sends its git bundle, the other machine merges it with its own writer and answers with its bundle, and this machine merges that. With the MacBook linked to the mini and NickPC, one round brings all three to the same memories. Merge rules (`LedgerWriter.mergeBundle`, no rename detection): indexes are rebuilt, a memory archived on either machine stays archived, a proposal kept or dropped on either machine leaves every inbox (keep beats drop if they disagree), otherwise this machine's copy wins a conflict.
