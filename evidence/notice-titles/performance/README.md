# Shell projection timings

The proposed optimization missed the performance gate. Warm single-thread lookups improved, including the pending question on 20,001 activities. A coordinator’s changed final reply and the full snapshot were slower in both final runs.

Main was `d8f6d6fc1f9606cf794bba4f49dda5e17bb343f5`. Final measured Git blobs were `32a79ad1a4c3047099eb66e765a6ccd9905175c0` (ProjectionSnapshotQuery.ts) and `d1a8a9d251a4db94ff55d58be2cede4bf271a152` (noticeExcerpt.ts). The pushed candidate is `d50b63104d61c6ea81d965ec9835e3fe35af3f94`, with a subsequent type-only fix to the SQL filter parameter. The host was an Apple M4, 10 logical CPUs, Node v24.22.1 and SQLite 3.53.4. The one-minute host load averaged 24 and 23 at the ends of the final runs. Tail timings include substantial host scheduling noise.

The harness calls the actual getThreadShellById and getShellSnapshot services against a file-backed WAL database. Repository identity resolution returns null for fixture roots. Each fresh seed has 60 Projects, 1,500 threads, 1,500 sessions and latest turns. Sixty Projects have coordinators, 60 ordinary threads stream, and one coordinator has a pending question following 20,000 historical activities. Each assistant reply has a greeting, heading, bold verdict and 140 Markdown list items containing links and code. The single-thread cases rotate across the fixture except the same pending question. The changed-reply case replaces the final message ID and its report in the current turn before each timed lookup. Both services read the same committed data. The clock includes the projection query, schema handling and object construction. It excludes wire serialization, provider processing and browser rendering.

For the final runs both implementations run in one process against separate connections to the same database. Each case alternates which implementation reads first. The harness records the first snapshot separately, warms eight cycles, then measures 320 single reads per steady case, 40 changed completions and 40 full snapshots per implementation. A second run adds a native SQLite worker, cycling across 60 streaming threads, updating the message text, message timestamp and thread timestamp for four threads per transaction and pausing five milliseconds per commit. It achieved 155.7 commits/s, about 623 projected thread/message pairs updated per second. This writer exercises projected writes directly.

## Final joined query

Values are milliseconds, given as p50/p95 within each run. The raw data includes every read and writer transaction latency.

### Idle

| Read | Main | Candidate |
| --- | ---: | ---: |
| ordinary | 0.086/0.628 | 0.067/0.370 |
| streaming | 0.074/0.528 | 0.058/0.401 |
| completion | 0.078/0.489 | 0.072/0.347 |
| input | 0.079/0.456 | 0.076/0.358 |
| snapshot | 57.149/267.071 | 61.841/300.256 |
| changedCompletion | 0.333/1.237 | 0.498/1.672 |

Cold first snapshot, one observation per implementation, was 93.52 ms on main and 84.71 ms on the candidate.

### Write

| Read | Main | Candidate |
| --- | ---: | ---: |
| ordinary | 0.079/0.474 | 0.063/0.280 |
| streaming | 0.072/0.432 | 0.056/0.241 |
| completion | 0.074/0.342 | 0.070/0.329 |
| input | 0.074/0.369 | 0.073/0.323 |
| snapshot | 54.533/86.924 | 56.795/94.447 |
| changedCompletion | 0.307/0.679 | 0.450/1.199 |

Cold first snapshot, one observation per implementation, was 78.50 ms on main and 80.50 ms on the candidate.

The full snapshot grew from 1,679,991 to 1,702,225 UTF-8 JSON bytes in this fixture, a difference of 22,234 bytes (1.32%). The final request returned “Which report should we publish?” and the reported completion began with the actual verdict. The paired JSON records both strings.

## Earlier runs

The initial four captures measured unchanged main and the original PR projection in separate processes before tuning. Each cell is the raw p50/p95 in ms. They establish the magnitude of the original history scan/formatting cost. They have less control over inter-process noise.

### Original idle

| Read | Main | Original PR |
| --- | ---: | ---: |
| ordinary | 0.090/0.502 | 0.272/0.758 |
| completion | 0.083/0.435 | 3.398/6.857 |
| input | 0.078/0.482 | 6.949/10.575 |
| snapshot | 69.192/101.708 | 268.153/367.533 |
| changedCompletion | 0.402/1.144 | 4.350/6.883 |

### Original write

| Read | Main | Original PR |
| --- | ---: | ---: |
| ordinary | 0.077/0.206 | 0.297/0.844 |
| completion | 0.070/0.163 | 3.089/5.513 |
| input | 0.063/0.187 | 6.240/8.927 |
| snapshot | 42.466/55.143 | 237.735/337.344 |
| changedCompletion | 0.265/0.447 | 3.612/5.659 |

The intermediate four passes compared optimized single-thread reads before consolidating the three snapshot core queries. Pass 2 reversed initial read order. The changed-completion median residual persisted across these configurations.

| Run | Changed completion main | Changed completion candidate | Snapshot main | Snapshot candidate |
| --- | ---: | ---: | ---: | ---: |
| pass-idle-1 | 0.332/1.150 | 0.456/1.202 | 46.001/74.611 | 51.685/86.695 |
| pass-idle-2 | 0.271/0.469 | 0.438/0.758 | 41.507/55.343 | 42.519/55.276 |
| pass-write-1 | 0.279/0.555 | 0.400/0.693 | 46.437/115.388 | 47.061/81.804 |
| pass-write-2 | 0.269/0.560 | 0.423/1.115 | 43.521/73.140 | 46.042/69.968 |

## Reproduction

Use Node 24 and installed dependencies in separate worktrees for exact main and the measured candidate. Use a fresh output directory each time. The scripts stage a temporary hidden runner under the selected worktree’s apps/server for native TypeScript resolution. The paired runner executes the candidate’s shared code and resolves main’s projection module from the baseline checkout.

```sh
bash paired.sh "$candidate" "$baseline" "$output" joined-idle-1 joined-write-1
python3 summarize.py "$output"/*.json
```

For the original standalone benchmark, invoke `bash run.sh "$repo" "$output" base-idle 0` in a main checkout, then repeat with the original PR checkout and label `before-idle`. Set the fourth argument to 1 and use distinct output labels to measure writes.

## Existing index migrations

Copy migrations.mts to apps/server/.notice-migrations.mts in an installed checkout, then run from apps/server:

```sh
MIGRATION_OUTPUT=/tmp/notice-migrations.json node --experimental-transform-types .notice-migrations.mts
```

The runner verifies all three migration 057 indexes and the earlier (thread_id, created_at) activity index on fresh databases and real upgrades from schemas 056, 062 (0.0.104), and 063 (0.0.106). It inserts and reads a preexisting activity on each upgrade. migrations.json records the columns and migrations actually applied. The candidate introduces no migration.
