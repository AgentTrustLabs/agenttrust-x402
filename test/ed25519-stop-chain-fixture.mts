// Fixture for test/ed25519-stop-regression.test.mts — a process chain
// with the SAME shape as the real signing service in
// test/ed25519-signing-and-fee-validation.test.mts: it is run through
// `npx tsx <this file> ...`, so one spawn produces npx -> sh (dash) ->
// tsx -> node leaf, all in the runner's process group, non-detached.
// The leaf holds an ACTIVE unix socket server (like the real service,
// which holds its IPC socket) and then sleeps.
//
// argv: [marker] [sockPath | '-'] [mode]
//   marker   — identity marker, passed as argv so it is present in every
//              descendant's cmdline for the helper's verification and
//              for the /proc sweeps (distinct string ED25519STOPREG).
//   sockPath — unix socket path to listen on, or '-' for no socket.
//   mode     — 'plain' (default), 'decoy-same-group', 'no-forward'.
//
// Modes:
//   plain            — socket server + SIGTERM handler that closes the
//                      server (graceful close unlinks the socket, like
//                      scripts/signing-service.mts) then exits 0.
//   decoy-same-group — as plain, plus the leaf spawns an intermediate
//                      bash that backgrounds a decoy sleep and exits at
//                      once, so the decoy reparents to init (PPID 1)
//                      while KEEPING this chain's PGID. The decoy is
//                      therefore in the process group but NOT a snapshot
//                      descendant — the exact-PID-only helper must never
//                      signal it, while any group signal would kill it.
//   no-forward       — as plain, plus the leaf spawns a grandchild sleep
//                      and installs a SIGTERM handler that exits
//                      WITHOUT signalling the grandchild. This mimics
//                      the proven npx -> sh break: a middle process that
//                      dies on SIGTERM without forwarding, so a
//                      wrapper-only SIGTERM (or a direct SIGTERM to the
//                      middle) leaves the grandchild alive. Used only by
//                      the negative control (§07).
//
// FILE MODE: this file MUST stay world-readable (0644) — the chain runs
// as the same uid as the runner, but a mode regression would make the
// leaf crash at startup and fake a cascade (see test/owner-stop.mts
// header for the same failure on the Owner fixture).
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';

const marker = process.argv[2] ?? 'ED25519STOPREG';
const sockPath = process.argv[3] ?? '-';
const mode = process.argv[4] ?? 'plain';

let server: ReturnType<typeof createServer> | null = null;
if (sockPath !== '-') {
  server = createServer((c) => {
    c.end('ed25519-stop-fixture');
  });
  server.on('error', () => {
    /* bind failure is the test's verdict, not a leaf crash */
  });
  server.listen(sockPath);
}

if (mode === 'decoy-same-group') {
  // Intermediate bash backgrounds the decoy and exits immediately.
  spawn('bash', ['-c', `exec -a "ED25519STOPREG-DECOY-${marker}" sleep 120 &`], {
    stdio: 'ignore',
  });
}

if (mode === 'no-forward') {
  // Grandchild sleep; the leaf's SIGTERM handler below exits without
  // ever signalling it — the non-forwarding middle of the control.
  spawn('bash', ['-c', `exec -a "ED25519STOPREG-GRANDCHILD-${marker}" sleep 120 &`], {
    stdio: 'ignore',
  });
}

// Graceful close on SIGTERM (plain/decoy modes): close the socket
// server, then exit. In no-forward mode the handler still runs, but
// the grandchild is never signalled — that is the point of the mode.
process.on('SIGTERM', () => {
  if (server) {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  } else {
    process.exit(0);
  }
});

setTimeout(() => {}, 60_000);
