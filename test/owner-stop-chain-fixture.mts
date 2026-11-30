// Fixture for test/owner-stop-regression.test.mts (§04, §06, §07): a
// process that behaves like the REAL Owner, run through the REAL sudo ->
// env -> npx -> tsx -> node chain — the same shape as the Owner chain in
// the IPC suites. That shape matters: sudo forwards a signal to npx,
// npm forwards it to sh, and sh dies without forwarding, so the tsx
// wrapper and this node survive a group signal from a non-root runner.
// A bare `node -e` leaf would NOT reproduce that (sudo forwards straight
// to it), so the bare shape must never be used for the cross-UID tests.
//
// The leaf holds an ACTIVE unix socket server (like the real Owner,
// which holds an IPC socket) and then sleeps. The socket is what makes
// this a faithful Owner stand-in: §06 proves the socket is really free
// after the stop (bindable again, fresh server answers).
//
// argv: [marker] [sockPath | '-'] [mode]
//   marker   — identity marker, passed as argv so it is present in every
//              descendant's cmdline for the helper's verification.
//   sockPath — unix socket path to listen on, or '-' for no socket.
//   mode     — 'plain' (default) or 'decoy-same-group': the leaf spawns
//              an intermediate bash that backgrounds a decoy sleep and
//              exits at once, so the decoy reparents to init (PPID 1)
//              while KEEPING this chain's PGID. The decoy is therefore
//              in the process group but NOT a snapshot descendant — the
//              exact-PID-only helper must never signal it, while any
//              group signal would kill it.
//
// FILE MODE: this file MUST be readable by authowner (0644). It was
// 0660 locally (umask 0007) and landed in the sandbox as 0640 after a
// tarball re-extraction, so the uid-997 leaf crashed at startup with
// EACCES opening it and the whole chain exited upward — which looked
// exactly like a "full cascade" and broke the 04d/04g/07c premise
// checks (29 Nov 2026, proven in the Phase 1 audit). The regression
// suite preflights readability by authowner before spawning.
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';

const marker = process.argv[2] ?? 'B1REG';
const sockPath = process.argv[3] ?? '-';
const mode = process.argv[4] ?? 'plain';

if (sockPath !== '-') {
  const server = createServer((c) => {
    c.end('b1-fixture');
  });
  // A bind failure must not crash the leaf (that would mimic the old
  // EACCES cascade); the TEST asserts the bind separately and fails
  // loudly there if the socket never appears.
  server.on('error', () => {
    /* bind failure is the test's verdict, not a leaf crash */
  });
  server.listen(sockPath);
}

if (mode === 'decoy-same-group') {
  // Intermediate bash backgrounds the decoy and exits immediately.
  spawn('bash', ['-c', `exec -a "B1REG-DECOY-SAME-GROUP-${marker}" sleep 120 &`], {
    stdio: 'ignore',
  });
}

setTimeout(() => {}, 60_000);
