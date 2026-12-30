# Development

## First checkout

Install `vp` using the [root README](../../README.md#install-vp). The checkout requires Node 24;
Bun is optional. From the repository root:

```sh
vp i
vp run dev
```

Open the pairing URL printed by the dev runner. The bare origin does not authenticate
a new browser.

Prefer a container? See [Dev container](../internals/devcontainer.md) for VS Code and Codespaces setup.

## Choosing a dev process

Use `vp run dev` for server and web, or `vp run dev:desktop` for the Electron client.
`dev:server` and `dev:web` start those processes separately.
See the [mobile README](../../apps/mobile/README.md) for native builds and Metro.

Flags go directly after the task name, for example `vp run dev --home-dir /tmp/t3code-dev`.
Add `--browser` to open a browser automatically.

### State and ports

Linked worktrees use an existing local `.cplane` or default to a local `.t3`.
This takes precedence over `CPLANE_HOME`, `CP_HOME` and `T3CODE_HOME`.
Pass `--home-dir` to explicitly select a fresh, isolated development directory.
Never start a development server against live state or a copy of it.

Read ports from the `[dev-runner]` output. Worktrees derive stable preferences from their paths,
but occupied ports can shift them. `T3CODE_PORT_OFFSET` or `T3CODE_DEV_INSTANCE` can select a
different preference when needed.

### Sharing and remote debugging

`vp run dev --share` publishes the web port over the machine's tailnet and prints a pairing URL
for that origin. Give the tester the complete URL, including its token. The dev runner removes
its mapping on exit. Machines with the personal dev-tailnet helper installed at
`~/.local/lib/dev-tailnet/dev-tailnet.mjs` automatically share `dev` and `dev:web` runs
outside CI. Set `DEV_TAILNET=0` to keep a run local. Automatic sharing uses the installed helper at the web port plus 20000, preserves
existing Serve listeners, and closes its foreground session when the runner stops.
Explicit `--share` retains its existing same-port, background mapping behavior. Desktop and server-only runs remain unchanged.

Leave `VITE_HTTP_URL` and `VITE_WS_URL` unset. Vite proxies the backend through the browser's
origin so the same build works over localhost and remote connections.

Shared runs enable bundled dev to avoid a network round trip for each import level.
`T3CODE_BUNDLED_DEV=0` opts out when debugging bundler differences. Two reload traps matter
when changing this setup:

- The web entry must dynamically import the app so React refresh initializes before application
  chunks. Static imports can work on first load and fail after a route split.
- Bundled dev rebuilds Tailwind through watched files. Its ordinary Vite hot-update hook expects
  a server/module graph that Rolldown does not provide.

The workarounds live in the [web entry](../../apps/web/src/bootstrap.ts) and
[Tailwind plugin](../../apps/web/vite/tailwind.ts).

#### Reusable dev credential

Use this only on a hostname where you trust every service. Browsers send cookies to all ports
on that hostname. Any service you visit there can receive the reusable admin credential,
including services unrelated to Control Plane. If you run untrusted services on that hostname, keep
normal per-environment pairing instead.

To use one browser profile across web dev worktrees on the same hostname, generate one fixed
value once:

```sh
openssl rand -hex 32
```

Put that value in the main checkout's gitignored `.env`:

```dotenv
T3CODE_DEV_AUTH_TOKEN=<the value generated above>
```

The `t3.json` Setup Worktree commands on Unix and Windows link that file to each worktree's
`.env`. The dev runner reads repository env files at startup. `.env.local` and inherited process
environment values override `.env`, so no per-worktree export is needed after setup.

For a manual worktree or launcher without that link, export the same fixed value instead:

```sh
export T3CODE_DEV_AUTH_TOKEN="<the value generated above>"
```

Do not generate a new value at startup. Start or restart `vp run dev --share` after configuration,
then open its printed startup pairing URL once per browser profile on that hostname. Later web dev
servers on the same hostname accept the shared cookie across ports. The cookie expires after 30
days. Reload an old tab if its URL now serves a replacement environment.

The token and startup pairing URLs are reusable administrative secrets. Never put them in a
commit, pull request, or public output. Every server still seeds its own auth database record at
startup and keeps its own SQLite data, signing key, and revocation state. Desktop and non-dev
servers ignore the value. See [environment authentication](../internals/environment-auth.md#reusable-dev-credential)
for the security model.

## Checks

Run checks for the files and packages you changed:

```sh
vp test run <files>
vp lint <files>
vp run --filter <package> typecheck
```

Use `vp run lint:mobile` for native mobile changes. CI owns the full suite; see
[ci.yml](../../.github/workflows/ci.yml) for its current jobs.
The [manual Windows lane](../../.github/workflows/windows-tests.yml) is available for focused
Windows investigation while that suite is not a required gate.

### Large database check

SQLite runs on the server's main thread, so one slow statement freezes every client. Run this before a
release, and after changing `agentPushes.ts`, database retention, or an index they use:

```sh
node apps/server/scripts/large-database-check.ts --dir ~/cp-large-db                  # 1.7 GB
node apps/server/scripts/large-database-check.ts --dir ~/cp-large-db --size office-1  # 3.6 GB
```

The first run writes a synthetic database into `--dir` and keeps it. Each run then sweeps a temporary copy,
so allow twice the size in free disk. The check fails when one statement takes more than 250 ms, when the
event loop gets no turn for more than 500 ms, or when a delivery query answers wrongly. It also fails when
retention loses a row it must keep, or sweeps again within five minutes of a sweep that deleted nothing. The
first sweep that deletes rows is reported on its own. Fix the cause rather than raising a limit.

The lookup a server runs at startup is also timed with the database out of memory, as after a restart, and
judged by the same limits. Only that one file is dropped from memory. If any of the file
is still in memory, the output says NOT A COLD RUN and the check fails. Dropping the file needs Linux with GNU
`dd` and `fincore`, so on macOS the check prints its other measurements but never passes. In a virtual machine
the host may still hold the file in its own memory, which the check cannot see.

Run it on a quiet machine at normal priority: other work, or a wrapper that lowers CPU or disk priority,
inflates the times. The time to open the database, migrations included, is printed but not judged. To see what
new migrations cost, generate the database from the previous release first.

### Response time check

This starts a built server on a made-up copy of a busy coordinator machine's data and measures whether the
app feels instant: 95% of every kind of client request under 100 ms, and no main thread stall over 250 ms.

```sh
(cd apps/server && vp pack)
node apps/server/scripts/instant-feel-bench.ts --dir ~/cp-instant-feel --runs 3 --output result.json
```

The first run writes 1.6 GB of data into `--dir` and keeps it. To compare commits, name the `dist/bin.mjs` of
each built checkout: `--server main=PATH --server change=PATH`. They take turns on the same data and end in one
table. Generate the data from the oldest commit, because an older server cannot open a database with newer
migrations. Add `--cache cold` to start with
the database out of memory, as after a restart (Linux only).

To find what caused a stall, add `--profile`. It lists the source lines that had the CPU during each stall and
saves the CPU profile beside the result. Profiling slows the server, so take the timings from runs without it.
Measure on a quiet machine: each run prints how busy the machine was, and other work inflates every number. A
stall whose CPU time is far below its length was mostly the machine's doing.

Agents, linked machines and `gh` are local stand-ins and the server's clock starts at the time of the data, so
nothing outside the machine is contacted.

### Unused code

`vp run knip:check` checks unused files and dependencies across the repo, then
unused runtime exports in `apps/server`, `apps/desktop`, `apps/web`, and every internal package under
`packages/`. CI enforces both checks.
Exported types and Effect schemas are allowed without consumers. The schema preprocessor
recognizes schema types, including aliases and schema classes; functions that create or decode
schemas remain checked. Canonical Effect service construction APIs stay exported with an explicit
`@public` annotation, which Knip recognizes. Completely unused files remain checked too.
Named exports in web UI component modules are kept as complete component sets. Knip ignores
unused exports in `apps/web/src/components/ui/*.tsx`, while still reporting an entire unused file.
Use `vp run knip --workspace apps/web` to audit one workspace, including exports,
or `vp run knip:production --workspace apps/web` to find code kept alive only by tests.
The full export audit still has findings and is not a repo-wide CI gate. Extend the
export check's workspace selectors as more workspaces become clean. Review callers before
deleting code; production mode can also report development scripts and test fixtures.
Runtime-discovered entrypoints and dependency exceptions belong in [knip.jsonc](../../knip.jsonc).

## Desktop artifacts

Local artifact builds are unsigned by default and write to `release/`:

```sh
vp run dist:desktop:dmg
vp run dist:desktop:linux
vp run dist:desktop:win
```

DMGs default to the host architecture. Use `--arch` to choose another target and `--keep-stage`
to retain packaging files for inspection. Run `vp run dist:desktop:artifact --help` for other
options.

### Linux AppImage prerequisites

Build on Linux because the browser-secret helper links against the host's libsecret. Install
Rust, C/C++ build tools, libsecret development headers, pkg-config, and ImageMagick.

Ubuntu and Debian:

```sh
sudo apt-get update
sudo apt-get install cargo rustc build-essential libsecret-1-dev pkg-config imagemagick
```

Fedora:

```sh
sudo dnf install rust cargo gcc gcc-c++ make libsecret-devel pkgconf-pkg-config ImageMagick
```

Arch Linux:

```sh
sudo pacman -S rust base-devel libsecret pkgconf imagemagick
```

The C toolchain, pkg-config, and libsecret headers are also needed for Linux desktop development.

### macOS DMG prerequisites

Install the Xcode Command Line Tools with `xcode-select --install` and install Rust.
For a cross-architecture or universal build, add the requested Rust targets:

```sh
rustup target add aarch64-apple-darwin x86_64-apple-darwin
```

### Windows installer prerequisites

Install Rust, Python 3, and Visual Studio Build Tools with **Desktop development with C++**.
Include the Windows SDK and the MSVC build tools and Spectre-mitigated libraries for the target
architecture. Add its Rust target:

```powershell
rustup target add x86_64-pc-windows-msvc
# For an ARM64 installer:
rustup target add aarch64-pc-windows-msvc
```

NSIS is downloaded by electron-builder. WSL support additionally needs the Linux CLI archive
passed as `--wsl-runtime`; see the
[release runbook](./release.md#windows-payload-topology-and-update-validation).

### Signing and passkeys

Add `--signed` after configuring the platform credentials in the
[release runbook](./release.md). macOS passkeys need a signed, provisioned app; follow the
[Connect setup](./connect-setup.md#desktop-passkeys) for local signing and renderer HMR.
