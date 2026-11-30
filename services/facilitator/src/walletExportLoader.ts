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
 *     parse, `assertWalletExportFile0600` (via `inspectWalletExportFile`)
 *     requires the export to be a regular file, NOT a symlink, mode 0600
 *     exactly (full permission + setuid/setgid/sticky bits, `& 0o7777` —
 *     0o4600 does NOT pass as 0600), and owned by the process UID
 *     (`process.getuid()` where available; on platforms without `getuid`
 *     the owner check is skipped and that is documented, not silently
 *     treated as verified). A violation throws a generic
 *     `WalletExportError` naming the path and the offending mode/owner —
 *     never key material. This is the CANONICAL check: the sponsor
 *     launcher (`scripts/sponsor-wallet-service.mts`) and the facilitator
 *     startup inspector (`services/facilitator/src/server.ts`) both
 *     delegate to it, so no caller can silently skip the gate.
 *     Residual, NOT fixed here: TOCTOU — the lstat check and the later
 *     read are separate syscalls, so a path swapped between them is not
 *     detected; and only the final path component is lstat-checked, so a
 *     symlinked parent directory is not rejected. Both are noted, not
 *     claimed fixed.
 *   - The facilitator / IPC client / gateway are never involved.
 */

import { lstatSync, readFileSync } from 'node:fs';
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
  | 'not-regular'
  | 'world-readable'
  | 'group-writable'
  | 'group-readable'
  | 'bad-mode'
  | 'wrong-owner';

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
 * CANONICAL strict-0600 gate for wallet export files.
 *
 * Non-throwing: returns `{ ok: true, mode }` or `{ ok: false, code, reason, mode }`.
 * Uses `lstatSync` (never follows a symlink) and checks, in order:
 *   1. path present, file exists and is stattable;
 *   2. not a symlink (`lstat().isSymbolicLink()` — a symlink to a 0600 file is rejected);
 *   3. a regular file;
 *   4. mode 0600 EXACTLY over the full `& 0o7777` bits — 0640, 0610, 0644,
 *      0666, 0604 are all rejected, as are setuid/setgid/sticky variants
 *      such as 0o4600 (the old `& 0o777` mask let those pass as 0600);
 *   5. owner UID equals the process UID (`process.getuid()`). There is NO
 *      root-owner exception: a root-owned file is accepted only when the
 *      process itself runs as root (uid 0 == uid 0). When `getuid` is
 *      unavailable (non-POSIX), the owner check is skipped and
 *      `processUid` is null — documented here, not treated as verified.
 *
 * TOCTOU residual: the lstat and the later read are separate syscalls; a
 * path replaced between them is not detected. Callers must still read the
 * same path immediately after this check and must not claim atomicity.
 */
export function inspectWalletExportFile(path: string): WalletExportFileInspection {
  if (typeof path !== 'string' || path.trim() === '') {
    return { ok: false, code: 'path-required', reason: 'wallet export path is required' };
  }
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch {
    return { ok: false, code: 'missing', reason: 'wallet export file does not exist or is not readable' };
  }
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
 * Throwing form of `inspectWalletExportFile`: throws a generic
 * `WalletExportError` naming the path and the offending mode/owner, never
 * key material. The missing-file message keeps the loader's established
 * wording ("could not be read") so existing fail-closed diagnostics match.
 */
export function assertWalletExportFile0600(path: string): void {
  const insp = inspectWalletExportFile(path);
  if (insp.ok) return;
  if (insp.code === 'path-required') {
    throw new WalletExportError('wallet export path is required');
  }
  if (insp.code === 'missing') {
    throw new WalletExportError(`wallet export file could not be read: ${path}`);
  }
  const detail = [
    `path=${path}`,
    insp.mode !== undefined ? `mode=${insp.mode}` : null,
    insp.code === 'wrong-owner' ? `owner uid=${insp.ownerUid}, process uid=${insp.processUid}` : null,
  ]
    .filter((p): p is string => p !== null)
    .join(', ');
  throw new WalletExportError(`${insp.reason} (${detail})`);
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

  // Strict-0600 gate BEFORE any read or parse: a 0640/0644 sender or
  // sponsor export, a symlink, or a wrong-owner file never reaches the
  // reader — including when the reader/parser are test doubles, so a stub
  // cannot bypass the gate. Runs on the real path regardless of `deps`.
  assertWalletExportFile0600(path);

  const readFile = deps.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
  const parse = deps.parseWallet ?? ((raw: string) => parseWallet(raw));
  const requireOne = deps.requireThresholdOne !== false;

  let raw: string;
  try {
    raw = readFile(path);
  } catch {
    throw new WalletExportError('wallet export file could not be read');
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
