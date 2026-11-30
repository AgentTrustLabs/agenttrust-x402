/**
 * Bounded local loader for a Concordium Wallet export.
 *
 * Reads a wallet-export JSON file from an explicitly configured local path and
 * constructs an SDK `AccountSigner` using the supported SDK APIs
 * (`parseWallet` + `buildAccountSigner`). The facilitator never sees the result:
 * this module is intended to run inside the signing-service process only.
 *
 * Security invariants:
 *   - The export is read from a local file path supplied by the operator.
 *   - Nothing from the file (address, credentials, keys, signatures) is logged,
 *     returned in errors, or echoed. Error messages are generic.
 *   - A missing path, missing file, malformed export, or construction failure
 *     throws a generic `WalletExportError`. There is no fallback signer.
 *   - `loadSponsorExportSigner` refuses to build a signer when the export's
 *     address does not match the configured sponsor — checked BEFORE the signer
 *     is built, so a mismatched export never yields a usable signer.
 *   - Strict-0600 file gate: BEFORE any read or
 *     parse, the loader requires the export to be a regular file, NOT a
 *     symlink, mode 0600 exactly (full permission + setuid/setgid/sticky
 *     bits, `& 0o7777` — 0o4600 does NOT pass as 0600), and owned by the
 *     process UID (`process.getuid()` where available; on platforms
 *     without `getuid` the owner check is skipped and that is documented,
 *     not silently treated as verified). A violation throws a generic
 *     `WalletExportError` naming the path and the offending mode/owner —
 *     never key material. This is the CANONICAL check: the sponsor
 *     launcher (`scripts/sponsor-wallet-service.mts`) and the facilitator
 *     startup inspector (`services/facilitator/src/server.ts`) both
 *     delegate to it, so no caller can silently skip the gate.
 *   - Open-by-handle read: the loader opens the export once with
 *     `O_RDONLY | O_NOFOLLOW`, validates the open descriptor with
 *     `fstat`, and reads through the descriptor — the metadata checked
 *     is the metadata of the bytes read, never a separate path lookup.
 *     Every parent directory is lstat-walked before the open and
 *     re-checked after the read, so a symlinked parent is rejected; and
 *     the descriptor is bound back to the path by comparing device +
 *     inode from `fstat(fd)` against `stat(realpath(path))`, so a file
 *     swapped in between the walk and the open, or between the open and
 *     the check, is refused instead of silently used. The descriptor is
 *     closed on every path, including failures.
 *   - The facilitator / IPC client / gateway are never involved.
 */

import { closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync, constants as fsConstants } from 'node:fs';
import type { Stats } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { AccountAddress, parseWallet, buildAccountSigner } from '@concordium/web-sdk';
import type { AccountSigner, WalletExportFormat } from '@concordium/web-sdk';

export class WalletExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WalletExportError';
  }
}

export interface WalletExportLoaderDeps {
  /** Override the file reader (tests inject a stub). */
  readFile?: (path: string) => string;
  /** Override the SDK parser (tests inject a stub). */
  parseWallet?: (raw: string) => WalletExportFormat;
  /** Override the SDK signer builder (tests inject a stub). */
  buildAccountSigner?: (exported: WalletExportFormat) => AccountSigner;
  /** Override the threshold policy. Defaults to requiring account + credential threshold 1. */
  requireThresholdOne?: boolean;
}

/** Stable reason a wallet export file failed the strict-0600 gate. */
export type WalletExportFileProblemCode =
  | 'path-required'
  | 'missing'
  | 'symlink'
  | 'symlink-parent'
  | 'parent-not-directory'
  | 'not-regular'
  | 'world-readable'
  | 'group-writable'
  | 'group-readable'
  | 'bad-mode'
  | 'wrong-owner'
  | 'file-replaced';

/** Result of the strict-0600 file gate. Metadata only — never file contents. */
export interface WalletExportFileInspection {
  ok: boolean;
  /** Stable problem code when `ok` is false. */
  code?: WalletExportFileProblemCode;
  /** Human-readable reason; names the rule and the offending mode/owner, never key material. */
  reason?: string;
  /** Observed mode, e.g. "0o600" / "0o640" / "0o4600" (full permission + setuid/setgid/sticky bits). */
  mode?: string;
  /** Observed owner UID, when the file could be statted. */
  ownerUid?: number;
  /** Process UID, or null when `process.getuid()` is unavailable (owner check skipped). */
  processUid?: number | null;
}

/**
 * Validate already-statted file metadata against the strict-0600 rule:
 * a regular file, mode 0600 exactly over the full `& 0o7777` bits, owned
 * by the process UID. Shared by the lstat-based inspector and by the
 * open-by-handle reader (which validates the `fstat` of the descriptor
 * it actually reads from, so the checked metadata cannot describe a
 * different file than the bytes read).
 */
function checkExportFileStats(st: Stats): WalletExportFileInspection {
  const modeFull = st.mode & 0o7777;
  const modeStr = `0o${modeFull.toString(8).padStart(3, '0')}`;
  if (st.isSymbolicLink()) {
    return {
      ok: false,
      code: 'symlink',
      reason: `wallet export file is a symlink — must be a regular file (mode=${modeStr})`,
      mode: modeStr,
      ownerUid: st.uid,
    };
  }
  if (!st.isFile()) {
    return {
      ok: false,
      code: 'not-regular',
      reason: `wallet export file is not a regular file (mode=${modeStr})`,
      mode: modeStr,
      ownerUid: st.uid,
    };
  }
  // Specific reasons first so diagnostics keep naming the offending bits;
  // the final check rejects anything else that is not exactly 0600
  // (e.g. group-execute 0610, world-write 0602/0604, setuid 0o4600).
  if (modeFull & 0o004) {
    return { ok: false, code: 'world-readable', reason: `wallet export file is world-readable (mode=${modeStr})`, mode: modeStr, ownerUid: st.uid };
  }
  if (modeFull & 0o020) {
    return { ok: false, code: 'group-writable', reason: `wallet export file is group-writable (mode=${modeStr})`, mode: modeStr, ownerUid: st.uid };
  }
  if (modeFull & 0o040) {
    return { ok: false, code: 'group-readable', reason: `wallet export file is group-readable (mode=${modeStr}) — must be 0600`, mode: modeStr, ownerUid: st.uid };
  }
  if (modeFull !== 0o600) {
    return { ok: false, code: 'bad-mode', reason: `wallet export file must be mode 0600 (mode=${modeStr})`, mode: modeStr, ownerUid: st.uid };
  }
  const processUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (processUid !== null && st.uid !== processUid) {
    return {
      ok: false,
      code: 'wrong-owner',
      reason: `wallet export file is not owned by the service user (owner uid=${st.uid}, process uid=${processUid})`,
      mode: modeStr,
      ownerUid: st.uid,
      processUid,
    };
  }
  return { ok: true, mode: modeStr, ownerUid: st.uid, processUid };
}

/**
 * lstat-walk every parent directory of a resolved absolute path. Returns
 * null when each ancestor exists, is a real directory, and is not a
 * symlink; otherwise the first failure as an inspection. A symlinked
 * parent would let the final component resolve outside the directory
 * the operator configured, so it is rejected even when the file it
 * reaches would otherwise pass.
 */
function inspectParentDirectories(resolvedPath: string): WalletExportFileInspection | null {
  const parts = resolvedPath.split('/').filter((p) => p !== '');
  let current = '';
  for (let i = 0; i < parts.length - 1; i++) {
    current += `/${parts[i]}`;
    let pst: Stats;
    try {
      pst = lstatSync(current);
    } catch {
      return { ok: false, code: 'missing', reason: 'wallet export file does not exist or is not readable' };
    }
    if (pst.isSymbolicLink()) {
      return {
        ok: false,
        code: 'symlink-parent',
        reason: 'wallet export file is inside a symlinked directory — parent directories must be real directories',
      };
    }
    if (!pst.isDirectory()) {
      return {
        ok: false,
        code: 'parent-not-directory',
        reason: 'wallet export parent path is not a directory',
      };
    }
  }
  return null;
}

/**
 * Throwing form of a failed inspection: a generic `WalletExportError`
 * naming the path and the offending mode/owner, never key material. The
 * missing-file message keeps the loader's established wording ("could not
 * be read") so existing fail-closed diagnostics match.
 */
function inspectionError(path: string, insp: WalletExportFileInspection): WalletExportError {
  if (insp.code === 'path-required') {
    return new WalletExportError('wallet export path is required');
  }
  if (insp.code === 'missing') {
    return new WalletExportError(`wallet export file could not be read: ${path}`);
  }
  const detail = [
    `path=${path}`,
    insp.mode !== undefined ? `mode=${insp.mode}` : null,
    insp.code === 'wrong-owner' ? `owner uid=${insp.ownerUid}, process uid=${insp.processUid}` : null,
  ]
    .filter((p): p is string => p !== null)
    .join(', ');
  return new WalletExportError(`${insp.reason} (${detail})`);
}

/**
 * CANONICAL strict-0600 gate for wallet export files.
 *
 * Non-throwing: returns `{ ok: true, mode }` or `{ ok: false, code, reason, mode }`.
 * Uses `lstatSync` (never follows a symlink) and checks, in order:
 *   1. path present, every parent directory exists, is a real directory,
 *      and is not a symlink (`symlink-parent` / `parent-not-directory`);
 *   2. file exists and is stattable;
 *   3. not a symlink (`lstat().isSymbolicLink()` — a symlink to a 0600 file is rejected);
 *   4. a regular file;
 *   5. mode 0600 EXACTLY over the full `& 0o7777` bits — 0640, 0610, 0644,
 *      0666, 0604 are all rejected, as are setuid/setgid/sticky variants
 *      such as 0o4600 (the old `& 0o777` mask let those pass as 0600);
 *   6. owner UID equals the process UID (`process.getuid()`). There is NO
 *      root-owner exception: a root-owned file is accepted only when the
 *      process itself runs as root (uid 0 == uid 0). When `getuid` is
 *      unavailable (non-POSIX), the owner check is skipped and
 *      `processUid` is null — documented here, not treated as verified.
 *
 * This is a point-in-time lstat inspection. It is a pre-check only: it
 * does not bind the inspected file to any later read. The loader's read
 * path (`readValidatedExportFile`) opens the file once and validates the
 * descriptor it reads from, so only a read through the loader carries
 * the open-by-handle property — a caller that inspects and then reads
 * the path itself re-opens the race.
 */
export function inspectWalletExportFile(path: string): WalletExportFileInspection {
  if (typeof path !== 'string' || path.trim() === '') {
    return { ok: false, code: 'path-required', reason: 'wallet export path is required' };
  }
  const parentProblem = inspectParentDirectories(resolvePath(path));
  if (parentProblem) return parentProblem;
  let st: Stats;
  try {
    st = lstatSync(path);
  } catch {
    return { ok: false, code: 'missing', reason: 'wallet export file does not exist or is not readable' };
  }
  return checkExportFileStats(st);
}

/**
 * Throwing form of `inspectWalletExportFile`: throws a generic
 * `WalletExportError` naming the path and the offending mode/owner, never
 * key material. The missing-file message keeps the loader's established
 * wording ("could not be read") so existing fail-closed diagnostics match.
 */
export function assertWalletExportFile0600(path: string): void {
  const insp = inspectWalletExportFile(path);
  if (insp.ok) return;
  throw inspectionError(path, insp);
}

/**
 * Open a wallet export once and read it through the open descriptor.
 *
 * The file is opened with `O_RDONLY | O_NOFOLLOW` (a symlink final
 * component fails the open instead of being followed), validated with
 * `fstat` on the descriptor (regular file, mode 0600 exactly, owner),
 * read through the descriptor, and only then bound back to the path:
 * the parent directories are lstat-walked again and the descriptor's
 * device + inode are compared against `stat(realpath(path))`. A path
 * swapped between the walk and the open, or between the open and the
 * binding check, resolves to a different device + inode and is refused,
 * so the bytes returned are always the bytes of the file the path
 * currently names — a swapped-in file is never silently used. The
 * descriptor is closed on every path, including failures.
 *
 * Throws a generic `WalletExportError` on any failure; never key material.
 */
function readValidatedExportFile(path: string): string {
  if (typeof path !== 'string' || path.trim() === '') {
    throw new WalletExportError('wallet export path is required');
  }
  const resolved = resolvePath(path);
  const parentProblem = inspectParentDirectories(resolved);
  if (parentProblem) throw inspectionError(path, parentProblem);
  let fd: number;
  try {
    fd = openSync(resolved, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch {
    // Classify the failure from the path (only for the error message —
    // the open already failed, so no content is trusted either way).
    const insp = inspectWalletExportFile(path);
    if (!insp.ok) throw inspectionError(path, insp);
    throw new WalletExportError('wallet export file could not be read');
  }
  try {
    const st = fstatSync(fd);
    const checked = checkExportFileStats(st);
    if (!checked.ok) throw inspectionError(path, checked);
    let raw: string;
    try {
      raw = readFileSync(fd, 'utf8');
    } catch {
      throw new WalletExportError('wallet export file could not be read');
    }
    // Bind the descriptor back to the path after the read: parents must
    // still be real directories, and the path must still resolve to the
    // exact file that was opened.
    const parentProblemAfter = inspectParentDirectories(resolved);
    if (parentProblemAfter) throw inspectionError(path, parentProblemAfter);
    let current: Stats;
    try {
      current = statSync(realpathSync(resolved));
    } catch {
      throw inspectionError(path, {
        ok: false,
        code: 'file-replaced',
        reason: 'wallet export file no longer matches the file that was opened — refusing replaced contents',
      });
    }
    if (current.dev !== st.dev || current.ino !== st.ino) {
      throw inspectionError(path, {
        ok: false,
        code: 'file-replaced',
        reason: 'wallet export file no longer matches the file that was opened — refusing replaced contents',
      });
    }
    return raw;
  } finally {
    closeSync(fd);
  }
}

/** Canonical base58 of an address string, or null if malformed. */
function canonicalAddress(value: unknown): string | null {
  try {
    if (typeof value !== 'string') return null;
    return AccountAddress.toBase58(AccountAddress.fromBase58(value));
  } catch {
    return null;
  }
}

/**
 * Parse + structurally validate a wallet export. Shared by the signer loader
 * and the address reader so both see the same validated export. Throws a
 * generic `WalletExportError` on any failure; nothing from the file is logged
 * or echoed.
 */
function parseWalletExport(path: string, deps: WalletExportLoaderDeps): WalletExportFormat {
  if (typeof path !== 'string' || path.trim() === '') {
    throw new WalletExportError('wallet export path is required');
  }

  // The export is read through an open descriptor (see
  // `readValidatedExportFile`): the gate runs on the descriptor actually
  // read from, so a 0640/0644 sender or sponsor export, a symlink, a
  // symlinked parent, or a wrong-owner file never yields bytes — and a
  // path swapped mid-read is refused instead of silently used. When a
  // test double supplies the reader, the lstat gate still runs on the
  // real path first, so a stub cannot bypass the gate; only the default
  // reader is descriptor-bound.
  const parse = deps.parseWallet ?? ((raw: string) => parseWallet(raw));
  const requireOne = deps.requireThresholdOne !== false;

  let raw: string;
  if (deps.readFile) {
    assertWalletExportFile0600(path);
    try {
      raw = deps.readFile(path);
    } catch {
      throw new WalletExportError('wallet export file could not be read');
    }
  } else {
    raw = readValidatedExportFile(path);
  }

  let exported: WalletExportFormat;
  try {
    exported = parse(raw);
  } catch {
    throw new WalletExportError('wallet export could not be parsed');
  }

  if (!exported || typeof exported !== 'object') {
    throw new WalletExportError('wallet export is not an object');
  }
  const value = (exported as { value?: unknown }).value;
  if (!value || typeof value !== 'object') {
    throw new WalletExportError('wallet export has no value');
  }
  const v = value as { address?: unknown; accountKeys?: { threshold?: unknown; keys?: unknown } };
  if (typeof v.address !== 'string' || v.address.length === 0) {
    throw new WalletExportError('wallet export has no address');
  }
  if (!v.accountKeys || typeof v.accountKeys !== 'object') {
    throw new WalletExportError('wallet export has no account keys');
  }
  const ak = v.accountKeys as { threshold?: unknown; keys?: unknown };
  if (typeof ak.threshold !== 'number' || !Number.isInteger(ak.threshold) || ak.threshold < 1) {
    throw new WalletExportError('wallet export has an invalid account threshold');
  }
  if (!ak.keys || typeof ak.keys !== 'object' || Object.keys(ak.keys).length === 0) {
    throw new WalletExportError('wallet export has no credentials');
  }
  for (const [ci, cred] of Object.entries(ak.keys as Record<string, { threshold?: unknown; keys?: unknown }>)) {
    if (!/^\d+$/.test(ci)) throw new WalletExportError('wallet export has a non-numeric credential index');
    if (!cred || typeof cred !== 'object') throw new WalletExportError('wallet export has a malformed credential');
    if (typeof cred.threshold !== 'number' || !Number.isInteger(cred.threshold) || cred.threshold < 1) {
      throw new WalletExportError('wallet export has an invalid credential threshold');
    }
    if (!cred.keys || typeof cred.keys !== 'object' || Object.keys(cred.keys).length === 0) {
      throw new WalletExportError('wallet export has a credential with no keys');
    }
  }

  if (requireOne) {
    if (ak.threshold !== 1) {
      throw new WalletExportError('wallet export account threshold must be 1 for the sponsor account');
    }
    for (const cred of Object.values(ak.keys as Record<string, { threshold: number }>)) {
      if (cred.threshold !== 1) {
        throw new WalletExportError('wallet export credential threshold must be 1 for the sponsor account');
      }
    }
  }

  return exported;
}

/** Build an `AccountSigner` from an already-parsed export. */
function buildSigner(exported: WalletExportFormat, deps: WalletExportLoaderDeps): AccountSigner {
  const build = deps.buildAccountSigner ?? ((e: WalletExportFormat) => buildAccountSigner(e));
  let signer: AccountSigner;
  try {
    signer = build(exported);
  } catch {
    throw new WalletExportError('signer construction failed');
  }
  if (!signer || typeof signer.sign !== 'function' || typeof signer.getSignatureCount !== 'function') {
    throw new WalletExportError('signer construction failed');
  }
  return signer;
}

/**
 * Load a wallet export from `path` and return an `AccountSigner`.
 *
 * Throws `WalletExportError` on any failure. Never returns a partial signer.
 */
export function loadWalletExportSigner(path: string, deps: WalletExportLoaderDeps = {}): AccountSigner {
  return buildSigner(parseWalletExport(path, deps), deps);
}

/**
 * Read a wallet export from `path` and return the full parsed export
 * (address, account keys, credentials) as validated by the shared parser.
 *
 * The read goes through the descriptor-bound path (`parseWalletExport`):
 * the bytes returned are the bytes of the file the path names at read
 * time, so a symlink, a symlinked parent, a wrong-mode file, or a file
 * swapped in mid-read is refused instead of silently used. Callers that
 * need more than the address (thresholds, credentials) read it here
 * instead of reading the path themselves.
 *
 * Throws `WalletExportError` on any failure.
 */
export function readWalletExport(path: string, deps: WalletExportLoaderDeps = {}): WalletExportFormat {
  return parseWalletExport(path, deps);
}

/**
 * Load a wallet export as the signer for a caller-supplied expected
 * address, refusing to build a signer when the export's address does
 * not match.
 *
 * The address check runs on the SAME parsed export the signer is built
 * from, in a single read: there is no second path read between the
 * check and the build, so the signer cannot belong to a different
 * address than the one checked. The check runs BEFORE the signer is
 * built, so a mismatched export never yields a usable signer.
 * Comparison is canonical (base58 round-trip on both sides). Error
 * messages are generic and contain no address.
 *
 * Throws `WalletExportError` with one of:
 * - 'expected address is not a valid account address'
 * - 'wallet export address is not a valid account address'
 * - 'wallet export address does not match expected address'
 */
export function loadWalletExportSignerForAddress(
  path: string,
  expectedAddress: string,
  deps: WalletExportLoaderDeps = {},
): AccountSigner {
  const expected = canonicalAddress(expectedAddress);
  if (expected === null) {
    throw new WalletExportError('expected address is not a valid account address');
  }
  const exported = parseWalletExport(path, deps);
  const rawAddress = (exported as { value?: { address?: unknown } }).value?.address;
  const exportAddr = canonicalAddress(rawAddress);
  if (exportAddr === null) {
    throw new WalletExportError('wallet export address is not a valid account address');
  }
  if (exportAddr !== expected) {
    throw new WalletExportError('wallet export address does not match expected address');
  }
  return buildSigner(exported, deps);
}

/**
 * Read a wallet export and return its account address.
 *
 * The address is validated for shape (non-empty string) but NOT canonicalized
 * here — callers that compare addresses must canonicalize both sides. Never
 * logs the address.
 */
export function getWalletExportAddress(path: string, deps: WalletExportLoaderDeps = {}): string {
  const exported = parseWalletExport(path, deps);
  const address = (exported as { value?: { address?: unknown } }).value?.address;
  if (typeof address !== 'string' || address.length === 0) {
    throw new WalletExportError('wallet export has no address');
  }
  return address;
}

/**
 * Load a wallet export as the sponsor signer, refusing to build a signer when
 * the export's address does not match the configured sponsor.
 *
 * The check runs BEFORE the signer is built, so a mismatched export never
 * yields a usable signer. Comparison is canonical (base58 round-trip on both
 * sides). Error messages are generic and contain no address.
 *
 * Throws `WalletExportError` with one of:
 * - 'configured sponsor address is not a valid account address'
 * - 'wallet export address is not a valid account address'
 * - 'wallet export address does not match configured sponsor address'
 */
export function loadSponsorExportSigner(
  path: string,
  sponsorAddress: string,
  deps: WalletExportLoaderDeps = {},
): AccountSigner {
  const configured = canonicalAddress(sponsorAddress);
  if (configured === null) {
    throw new WalletExportError('configured sponsor address is not a valid account address');
  }
  const exported = parseWalletExport(path, deps);
  const rawAddress = (exported as { value?: { address?: unknown } }).value?.address;
  const exportAddr = canonicalAddress(rawAddress);
  if (exportAddr === null) {
    throw new WalletExportError('wallet export address is not a valid account address');
  }
  if (exportAddr !== configured) {
    throw new WalletExportError('wallet export address does not match configured sponsor address');
  }
  return buildSigner(exported, deps);
}
