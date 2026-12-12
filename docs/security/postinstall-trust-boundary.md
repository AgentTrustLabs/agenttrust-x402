# Postinstall trust boundary

## What `postinstall` does

`package.json` defines:

```json
"postinstall": "npm run build:peercred",
"build:peercred": "sh scripts/build-peercred.sh"
```

Every `npm ci` / `npm install` — and, via `pretest`/`prebuild`, every
`npm test` / `npm run build` — compiles `scripts/authz-peercred.c` into
`scripts/authz-peercred` with the host C compiler and marks it
executable. The binary is gitignored (it is per-architecture) and is
rebuilt on each install.

## What the compiled program does — and does not do

`scripts/authz-peercred.c` (~40 lines) is a single-purpose helper: it
takes one argument (a file descriptor number), calls
`getsockopt(fd, SOL_SOCKET, SO_PEERCRED, ...)`, and prints the peer's
`{"uid":…,"gid":…,"pid":…}` as JSON on stdout. It performs:

- no network I/O,
- no file I/O besides stdout/stderr,
- no `exec`, no dynamic allocation, no secret handling.

Every trust-boundary caller executes it via `execFileSync(bin, ['0'], …)`
to verify the UID of the peer on a Unix socket:

- the Authorization Owner (`scripts/authz-owner.mts`), checking the
  facilitator peer on the Owner socket;
- the sponsor signing service (`services/facilitator/src/signingService.ts`),
  checking the facilitator peer on the signing socket;
- the Owner consume client (`services/facilitator/src/ownerAuthorization.ts`),
  checking the Owner peer client-side on the connected Owner socket;
- the agent signing service (`src/pairing/agentSigningService.ts`), checking
  the runtime peer on the agent-signing socket.

That UID check is a load-bearing security gate: it is what stops the
facilitator from impersonating the Owner or the signing service, and vice
versa. A test-only crash harness (`scripts/sqlite-crash-owner.mts`) invokes
the same helper the same way.

## What it does NOT do

- It does not fetch, download, or contact anything. The only input is
  the in-repo C source.
- It does not read, write, or print any key material.
- It does not install anything outside `scripts/`, and the build is
  atomic (temporary file + `mv`).

## The trust decision (operator)

Installing this repo executes in-repo C code at install time. That is a
deliberate, accepted trade-off, not an accident:

1. The C source is in-repo, short, and auditable; the compiler is
   pinned by `scripts/build-peercred.sh` to an allowlisted system
   toolchain (`cc`/`gcc`/`clang` in `/usr/bin`, `/bin`,
   `/usr/local/bin`, `/opt/homebrew/bin`). An arbitrary `$CC` from the
   install environment is refused — see the trust-decision comment at
   the top of that script. The build also pins `PATH` to the system
   directories, unsets compiler- and loader-relevant environment variables
   before any lookup, and resolves every helper it calls to an absolute
   path, so the install environment cannot redirect the build through a
   planted helper or header either.
2. The alternative — shipping a prebuilt binary — was rejected: a
   committed binary cannot be audited by reading the repo, is tied to
   one architecture, and would itself be a supply-chain artifact.
3. Moving the build out of install time (an explicit pre-launch step)
   was considered and deferred: `pretest`/`prebuild` already rebuild
   it, and the deployment launchers fail closed when the binary is
   absent. If an operator prefers no install-time compilation, run
   installs with `--ignore-scripts` and build explicitly with
   `npm run build:peercred` before starting any service.

## Adjacent install-time surface (known, not fixed here)

`npm ci` also runs install scripts bundled inside dependency tarballs.
`package-lock.json` marks `hasInstallScript: true` for `esbuild`,
`fsevents`, and `protobufjs`. Their tarball scripts were not verified here
and are not covered by the compiler pin above.
`npm ci --ignore-scripts` skips all of them (including this repo's
`postinstall`); a deployment that wants zero install-time code should
use that flag and build the peercred helper explicitly.
