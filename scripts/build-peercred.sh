#!/bin/sh
# Build the SO_PEERCRED helper for the CURRENT host architecture.
#
# scripts/authz-peercred is a native binary and must never be committed: a binary
# built on one architecture cannot execute on another (Exec format error).
# Source of truth: scripts/authz-peercred.c
#
# Fails loudly: a missing compiler or a compile error aborts the caller.
#
# TRUST DECISION — compiler selection (security hardening, d52042c4):
# This script runs at install time (postinstall) and its output binary is
# later executed by the facilitator and the Owner via execFileSync to read
# SO_PEERCRED peer credentials. Whoever controls the compiler controls that
# binary, so the compiler itself is a trust boundary. The previous version
# honoured an arbitrary $CC from the environment: anyone who controlled the
# install environment could point $CC at any executable and get it run as
# the compiler — and its output installed as the peercred helper.
#
# The rule now:
#   - Only the basenames cc, gcc, clang are ever accepted (allowlist).
#   - A bare name is resolved ONLY via `command -v` (PATH lookup), never
#     executed from a relative path or the current directory.
#   - An absolute path is accepted only if its basename is allowlisted.
#   - The resolved binary is canonicalised (symlinks followed) and must
#     live in a system toolchain directory: /usr/bin, /bin,
#     /usr/local/bin, or /opt/homebrew/bin. A compiler smuggled into
#     /tmp, $HOME, or a project directory is refused.
#   - The resolved binary must be a regular file and executable.
#   - Anything else — a name outside the allowlist, a path with extra
#     arguments ("gcc -m64"), a relative path, an unresolvable name —
#     refuses startup with a clear error. There is no fallback.
# This does not prove the system compiler is uncompromised (a root-level
# toolchain compromise is outside this script's reach); it removes the
# environment-variable redirection that an unprivileged attacker with
# control of the install env could previously use.
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
SRC="$ROOT/scripts/authz-peercred.c"
OUT="$ROOT/scripts/authz-peercred"

if [ ! -f "$SRC" ]; then
  echo "build-peercred: source not found: $SRC" >&2
  exit 1
fi

# Basenames that may ever act as the compiler.
ALLOWED_CC_NAMES="cc gcc clang"
# Directories a canonicalised compiler binary may live in.
ALLOWED_CC_DIRS="/usr/bin /bin /usr/local/bin /opt/homebrew/bin"

# canonical_path <path>: follow symlinks; fall back to the input when no
# canonicaliser exists. Prints the result on stdout.
canonical_path() {
  if command -v readlink >/dev/null 2>&1; then
    p=$(readlink -f "$1" 2>/dev/null) && [ -n "$p" ] && { printf '%s' "$p"; return 0; }
  fi
  if command -v realpath >/dev/null 2>&1; then
    p=$(realpath "$1" 2>/dev/null) && [ -n "$p" ] && { printf '%s' "$p"; return 0; }
  fi
  printf '%s' "$1"
}

# validate_compiler <candidate-path>: refuse unless the candidate's
# basename is allowlisted, the canonicalised binary lives in an
# allowlisted directory, and it is a regular executable file. Prints the
# canonical path on stdout.
#
# Two basenames are checked because distributions symlink the generic
# names: on Debian/Ubuntu /usr/bin/cc resolves to
# /usr/bin/x86_64-linux-gnu-gcc-13. The candidate basename is what the
# operator (or PATH) named, so it must be exactly cc, gcc, or clang.
# The canonical target's basename only needs to look like the same
# toolchain family (a versioned or target-triple-prefixed gcc/clang):
# the directory check is what keeps a smuggled compiler out, since
# writing into /usr/bin already requires privileges this script does
# not grant.
validate_compiler() {
  cand="$1"
  cand_base=$(basename "$cand")
  ok_name=0
  for n in $ALLOWED_CC_NAMES; do
    if [ "$cand_base" = "$n" ]; then ok_name=1; break; fi
  done
  if [ "$ok_name" -ne 1 ]; then
    echo "build-peercred: refusing compiler '$cand': basename '$cand_base' is not in the allowlist (cc, gcc, clang)" >&2
    exit 1
  fi
  real=$(canonical_path "$cand")
  real_base=$(basename "$real")
  dir=$(dirname "$real")
  case "$real_base" in
    cc|gcc|clang|cc-*|gcc-*|clang-*|*-cc|*-gcc|*-clang|*-cc-*|*-gcc-*|*-clang-*) ;;
    *)
      echo "build-peercred: refusing compiler '$cand' (resolves to '$real'): canonical basename '$real_base' is not a cc/gcc/clang toolchain binary" >&2
      exit 1
      ;;
  esac
  ok_dir=0
  for d in $ALLOWED_CC_DIRS; do
    if [ "$dir" = "$d" ]; then ok_dir=1; break; fi
  done
  if [ "$ok_dir" -ne 1 ]; then
    echo "build-peercred: refusing compiler '$cand' (resolves to '$real'): not in a system toolchain directory ($ALLOWED_CC_DIRS)" >&2
    exit 1
  fi
  if [ ! -f "$real" ] || [ ! -x "$real" ]; then
    echo "build-peercred: refusing compiler '$real': not a regular executable file" >&2
    exit 1
  fi
  printf '%s' "$real"
}

# resolve_compiler <bare-name>: PATH lookup via `command -v`, then validate.
resolve_compiler() {
  p=$(command -v "$1" 2>/dev/null) || return 1
  [ -n "$p" ] || return 1
  validate_compiler "$p"
}

CC_BIN=""
if [ -n "${CC:-}" ]; then
  # $CC is honoured ONLY in allowlisted forms. A value containing a space
  # (extra arguments, e.g. "gcc -m64") is never a bare name or a clean
  # absolute path, so it is refused rather than word-split and executed.
  case "$CC" in
    *\ *|*\	*)
      echo "build-peercred: refusing CC='$CC': compiler arguments are not accepted; set CC to a bare compiler name (cc, gcc, clang) or an absolute path to one" >&2
      exit 1
      ;;
    */*)
      case "$CC" in
        /*) CC_BIN=$(validate_compiler "$CC") ;;
        *) echo "build-peercred: refusing CC='$CC': relative compiler paths are not accepted; use a bare name or an absolute path" >&2; exit 1 ;;
      esac
      ;;
    *)
      CC_BIN=$(resolve_compiler "$CC") || {
        echo "build-peercred: refusing CC='$CC': not an allowlisted compiler resolvable via PATH (cc, gcc, clang)" >&2
        exit 1
      }
      ;;
  esac
else
  for c in cc gcc clang; do
    if p=$(resolve_compiler "$c" 2>/dev/null); then CC_BIN=$p; break; fi
  done
fi
if [ -z "$CC_BIN" ]; then
  echo "build-peercred: no C compiler found (tried cc, gcc, clang in system toolchain directories)" >&2
  exit 1
fi

TMP="$OUT.tmp.$$"
trap 'rm -f "$TMP"' EXIT INT TERM

# -O2 only; no arch flags, so the host toolchain targets the host by default.
"$CC_BIN" -O2 -o "$TMP" "$SRC"
chmod 0755 "$TMP"
mv -f "$TMP" "$OUT"
trap - EXIT INT TERM

echo "build-peercred: built $OUT with $CC_BIN for $(uname -m)"
