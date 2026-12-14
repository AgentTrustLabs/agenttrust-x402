/**
 * Opening SQLite databases that two processes share through one group.
 *
 * The pairing and A2A servers run as different users in a shared group and
 * open the same state and wallet database files, so those files must stay
 * group-writable (0660). SQLite creates a new database file 0644; under a
 * restrictive service umask (0007) that becomes group-read-only 0640 and
 * the second process fails with "attempt to write a readonly database".
 * The umask cannot fix this: it only clears permission bits, never adds
 * the group-write bit SQLite did not request.
 *
 * Two steps keep the mode right without widening access beyond the group:
 *   1. Pre-create an absent file with mode 0660 before SQLite opens it, so
 *      the file is group-writable from birth with no window in between.
 *      A zero-byte file is a valid empty SQLite database, and SQLite
 *      copies the main file mode to the -wal/-shm sidecars it recreates.
 *   2. On every open, chmod the database and any sidecars back to 0660,
 *      correcting drift on files created before this helper existed.
 *      Best-effort, like the discovery store: a chmod failure (for
 *      example the file is owned by the other service user, which is
 *      fine when the mode is already 0660) must not break startup.
 *
 * Only databases genuinely shared between processes use this helper.
 * Single-process databases keep their tighter default modes.
 */

import { chmodSync, closeSync, existsSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

/** Owner and shared group may read and write; nobody else has access. */
export const SHARED_DATABASE_MODE = 0o660;

function isFilePath(path: string): boolean {
  return path !== ':memory:' && !path.startsWith('file:');
}

/** Restore the shared mode on the database file and its WAL sidecars. */
export function ensureSharedDatabasePermissions(path: string): void {
  if (!isFilePath(path)) return;
  for (const suffix of ['', '-wal', '-shm']) {
    const file = `${path}${suffix}`;
    try {
      if (existsSync(file)) chmodSync(file, SHARED_DATABASE_MODE);
    } catch {
      /* best-effort drift correction; see header */
    }
  }
}

/**
 * Open (or create) a group-shared SQLite database at `path`, guaranteeing
 * the file is group-writable from creation and on every reopen.
 */
export function openSharedDatabase(path: string): DatabaseSync {
  if (isFilePath(path)) {
    try {
      // Append mode creates the file if absent and never truncates an
      // existing database; the mode applies only at creation.
      closeSync(openSync(path, 'a', SHARED_DATABASE_MODE));
    } catch {
      /* let DatabaseSync surface the real open failure below */
    }
  }
  const db = new DatabaseSync(path);
  ensureSharedDatabasePermissions(path);
  return db;
}
