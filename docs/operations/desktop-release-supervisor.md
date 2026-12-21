# Desktop package releases

Run on the signing Mac from the approved, clean version commit. Keep the job directory outside the checkout at `~/.control-plane-releases/Control-Plane-Apps/control-plane/VERSION`. Supply an approved `scope.json` matching [Scope](../../scripts/release-job.ts). The ordinary `vp run release:fork:desktop` command resolves the committed desktop version. An explicit `--release-version VERSION` selects the corresponding approved directory. The release still checks the commit and manifests. Use `--job DIRECTORY` or `CPLANE_RELEASE_JOB` for an explicit job path. The build-only `--skip-github --release-version VERSION` path cannot publish.

## Provisioning

Use absolute paths to the executable `scripts/release-adapter.ts` for `adapter` and `scripts/release-supervisor.ts` for `supervisor.command`. Omit `transport`. The independent rollout requires approval for mixed versions. Populate `independent.publicKey` with the receipt verification key and `approvedAtMs` with the approval time. Set `inputsSha256` using [measureInputs](../../scripts/lib/release-command-transport.ts) on the signing machine before approval. Include every helper executable, toolchain and non-secret configuration input in `supervisor.inputs`. Keep private keys outside the scope and receipts.

Provision these machine-specific bindings in `supervisor.operations`. Missing or uncertain results stop progress.

- `ledger` is an absolute SQLite path shared by jobs under one allocation authority. `sample` supplies a fresh [capacity snapshot](../../scripts/release-adapter-capacity.ts) for the requested workload.
- `checks` runs the approved validation plan and returns exact-tree checks and baseline evidence. `linux` builds the requested profile groups when needed, writing packages under the job's `linux/` directory. Both return a [Reply](../../scripts/release-job.ts) with evidence and independently verify any remote inputs before reuse.
- `signer` receives one base64 payload in the argument array and returns a JSON string containing its base64 Ed25519 signature. Restrict signing to the approved job.
- `hosts` maps each destination ID to its installed control helper. It must implement the [host calls](../../scripts/lib/release-command-transport.ts), expose a private mounted staging directory and enforce authority and the durable owner fence atomically with mutations. Pause retains the delivery fence. Recovery requires proof the previous owner has gone. The existing queue owner alone handles pending sends.

Each helper receives its operation as the first argument and one JSON object containing `request`, `method` and `args` on stdin. Return exactly one JSON value on stdout. The driver owns capacity claims, preparation intents, signature verification and Mac packaging. Only the parent job publishes.

## Interruption

Use `node scripts/release-job.ts pause DIRECTORY` to hold a job. Remove HOLD only after the hold is cleared, then rerun the same job. Stop is terminal. A held recovery may leave the process stopped with delivery paused. Reconcile the recorded attempt under its original fence before proceeding. Never erase intents or rerun uncertain commands to force progress.
