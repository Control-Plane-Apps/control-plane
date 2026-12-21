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

## Optional Mac service upgrade

Leave `supervisor.serviceUpgrade` absent for a shell-only release. To upgrade an existing independent service, approve a [ServicePolicy](../../scripts/lib/release-service-upgrade.ts) before measuring inputs. Its dedicated Ed25519 SPKI public PEM is embedded in the Mac build. Each selected Mac needs a private service root mounted on the supervisor, and read access to the same absolute job path with consistent ownership and immediate visibility of Stop and Hold. Use only hosts with that capability. The host helper must enforce the same fence and mirror local holds into the service root. Keep the service running when stopping the shell.

After signing the app, place the separately authorized UTF-8 ticket and raw Ed25519 signature at `JOB/service-upgrades/HOST/upgrade.json` and `upgrade.json.sig`, mode 0600. Sign the exact bytes. Include `action` set to `upgrade-desktop-service`, `reversible` set to true, `job` (absolute directory), `host`, `scopeSha256` (lowercase SHA-256 of JSON.stringify of the parsed scope), `approval`, `audit`, `generation`, `appId`, `from` (actual service version), `to`, `expiresAt` (epoch milliseconds), `runtimeId` (24 lowercase hex), and the 40-character lowercase code directory hashes `sourceHash` and `targetHash`. The supervisor never creates this authority. Revoke it by removing the source ticket. Keep the job available through activation and recovery. Reconcile any conflicting prior ticket before a later release.

The pinned host helper answers `serviceStatus` under the attempt fence using authenticated owner and staged bundle observations. Return `enabled`, `host`, `root`, `version`, `appId`, `generation`, `runtimeId`, `sourceHash` and `targetHash`. Report `shellVersion`, `serviceVersion`, `serviceAppId` and `serviceGeneration` with the authenticated session. A missing or stale service receipt fails health while preserving observed delivery receipts. A hold after retirement can leave the service stopped. Reconcile the writer and queue before resuming, and never issue another launch on an unknown outcome.

## Signed UI updates

Set `supervisor.uiPublicKey` to the approved UI signing key's Ed25519 SPKI public PEM before measuring package inputs. Keep it separate from the service and receipt keys. The supervised Mac build sets both main and preload pins. Omitting the UI key disables signed UI updates for that package even if an environment file contains a key.

For a UI-only job, use the same public key as `pin` in the separate `ui-scope.json`. Provision private host policy and evidence files under `userdata/desktop-ui/evidence` before shell startup. The receiver needs a local host identity, explicit scope permission, private inbox and a live independent service matching the approved generation. The controller, receiver and shell evidence signer each need distinct keys. Run `node scripts/stage-desktop-ui.mjs serve POLICY_DIRECTORY` on the destination during the approved window. An isolated validation shell must measure the packaged candidate and supply fresh signed validation before the controller signs. The serving shell supplies separate live observations. Keep validation and serving policies isolated, with identical approved scope bytes.

Run `node scripts/build-desktop-ui.mjs run DIRECTORY DIST` from the approved clean UI checkout with the signing key provided through private standard input. Confirm authenticated bridge evidence for each host. Reconcile any uncertain stage against the journal before retrying. Package approval alone never authorizes this job.
