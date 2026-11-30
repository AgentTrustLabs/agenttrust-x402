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
#
# PATH / compiler-env hardening: the allowlist above is necessary
# but not sufficient. The gcc driver honours GCC_EXEC_PREFIX,
# COMPILER_PATH, CPATH, C_INCLUDE_PATH, LIBRARY_PATH, LD_LIBRARY_PATH
# and friends when it looks for its subprograms (cc1, as, ld) and
# headers, and this script itself resolves its helpers (mv, dirname, …)
# through PATH — so an attacker who controls the install environment
# could redirect the build without ever touching $CC (proven vectors
# V1–V5). The sanitisation block immediately
# after `set -eu` therefore pins PATH and unsets every compiler-relevant
# variable before any lookup happens, and every helper is then called
# by absolute path. See test/build-peercred-env.test.mts.
set -eu

# ── Environment sanitisation ──────────────────────────────────────
# The $CC allowlist below stops a *named* rogue compiler, but the gcc
# driver also honours the process environment when it looks for its
# subprograms (assembler, cc1) and headers, and this script itself
# resolves every helper (mv, dirname, …) through PATH. An attacker who
# controls the install environment could therefore redirect the build
# without ever touching $CC (proven vectors V1–V5):
#   V1  fake `as` first on PATH is invoked by the gcc driver;
#   V2  COMPILER_PATH redirects the driver's cc1 lookup;
#   V3  fake `mv`/`chmod`/`dirname`/… first on PATH are invoked by the
#       script itself (ROOT is computed with `dirname "$0"`, so a fake
#       dirname also redirects which C file gets compiled — V5);
#   V4  CPATH/C_INCLUDE_PATH redirect <stdio.h> to an attacker header.
# So, before anything else in this script runs:
#   1. PATH is pinned to the two root-owned system directories. No
#      attacker-writable directory can ever win a lookup again.
#   2. Every compiler-relevant environment variable the gcc driver (and
#      the runtime loader, which loads the compiler's own shared
#      libraries) honours is unset, so no caller-supplied value can
#      reach a child process. $CC is NOT unset: it is the operator's
#      explicit choice and is validated by the allowlist below.
# Unset list, with the mechanism each one controls:
#   GCC_EXEC_PREFIX, COMPILER_PATH — gcc driver subprogram search
#     (cc1, as, ld); these override the driver's compiled-in paths.
#   CPATH, C_INCLUDE_PATH, CPLUS_INCLUDE_PATH, OBJC_INCLUDE_PATH,
#   OBJCPLUS_INCLUDE_PATH — gcc include search; CPATH is searched
#     before the system headers for every language.
#   LIBRARY_PATH — gcc link-time library search.
#   LD_LIBRARY_PATH, LD_PRELOAD, LD_AUDIT — the runtime loader's
#     search/preload/audit channels for every dynamically linked
#     binary this script runs, compiler included. Note LD_PRELOAD is
#     honoured by the loader for `sh` itself before this script ever
#     runs, so the unset here protects the compiler children, not
#     this interpreter; a caller that can set LD_PRELOAD on the
#     script's own invocation already controls this process.
#   DYLD_LIBRARY_PATH, DYLD_INSERT_LIBRARIES, DYLD_FRAMEWORK_PATH —
#     the macOS loader equivalents (this script also supports macOS
#     toolchains via /opt/homebrew/bin).
#   TMPDIR — gcc writes its temporary files there; unsetting restores
#     the compiled-in default (/tmp).
#   COLLECT_GCC_OPTIONS — internal gcc driver → collect2 channel.
# Deliberately NOT unset: CFLAGS/CPPFLAGS/LDFLAGS — the gcc driver
# never reads them (they are a make(1) convention); this script
# invokes the driver directly, never via make.
PATH=/usr/bin:/bin
export PATH
unset GCC_EXEC_PREFIX COMPILER_PATH CPATH C_INCLUDE_PATH CPLUS_INCLUDE_PATH \
  OBJC_INCLUDE_PATH OBJCPLUS_INCLUDE_PATH LIBRARY_PATH LD_LIBRARY_PATH \
  LD_PRELOAD LD_AUDIT DYLD_LIBRARY_PATH DYLD_INSERT_LIBRARIES \
  DYLD_FRAMEWORK_PATH TMPDIR COLLECT_GCC_OPTIONS

# ── Resolve every external utility AFTER the PATH is fixed ───────
# Each helper is resolved once, from the pinned PATH only, into an
# absolute-path variable, and the script calls the variable — never a
# bare name — from here on. A bare name after this point would be a bug:
# it would re-introduce the PATH lookup this block exists to remove.
# Approach: re-resolution via `command -v` AFTER sanitisation, rather
# than hardcoded /usr/bin/… paths. The two are equivalent in trust —
# `command -v` can now only return entries from /usr/bin and /bin,
# both root-owned system directories — but re-resolution stays correct
# on systems where a tool lives in /bin rather than /usr/bin (and vice
# versa), where a hardcoded path would break the legitimate build.
# The compiler is the one exception to the pinned PATH: its allowlist
# also spans /usr/local/bin and /opt/homebrew/bin (Homebrew toolchains),
# but those directories are probed by explicit absolute path in
# resolve_compiler() below, never by widening PATH — a planted `mv`
# or `as` there must never win a lookup.
# readlink/realpath are optional (canonical_path falls back to the
# input path when neither exists); every other utility is required and
# its absence fails the build loudly here, not mid-compile.
resolve_util() {
  p=$(command -v "$1" 2>/dev/null) || {
    echo "build-peercred: required utility '$1' not found in trusted PATH ($PATH)" >&2
    exit 1
  }
  [ -n "$p" ] || {
    echo "build-peercred: required utility '$1' not found in trusted PATH ($PATH)" >&2
    exit 1
  }
  printf '%s' "$p"
}
MV=$(resolve_util mv)
CHMOD=$(resolve_util chmod)
BASENAME=$(resolve_util basename)
DIRNAME=$(resolve_util dirname)
UNAME=$(resolve_util uname)
RM=$(resolve_util rm)
READLINK=$(command -v readlink 2>/dev/null || true)
REALPATH=$(command -v realpath 2>/dev/null || true)

ROOT=$(cd "$("$DIRNAME" "$0")/.." && pwd)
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
  if [ -n "$READLINK" ]; then
    p=$("$READLINK" -f "$1" 2>/dev/null) && [ -n "$p" ] && { printf '%s' "$p"; return 0; }
  fi
  if [ -n "$REALPATH" ]; then
    p=$("$REALPATH" "$1" 2>/dev/null) && [ -n "$p" ] && { printf '%s' "$p"; return 0; }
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
  cand_base=$("$BASENAME" "$cand")
  ok_name=0
  for n in $ALLOWED_CC_NAMES; do
    if [ "$cand_base" = "$n" ]; then ok_name=1; break; fi
  done
  if [ "$ok_name" -ne 1 ]; then
    echo "build-peercred: refusing compiler '$cand': basename '$cand_base' is not in the allowlist (cc, gcc, clang)" >&2
    exit 1
  fi
  real=$(canonical_path "$cand")
  real_base=$("$BASENAME" "$real")
  dir=$("$DIRNAME" "$real")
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

# resolve_compiler <bare-name>: trusted-PATH lookup via `command -v`,
# then validate. The PATH lookup can only see /usr/bin and /bin (pinned
# above); compilers in the remaining allowlisted toolchain directories
# (/usr/local/bin, /opt/homebrew/bin) are probed by explicit absolute
# path, so a bare name still resolves there without widening PATH.
resolve_compiler() {
  if p=$(command -v "$1" 2>/dev/null) && [ -n "$p" ]; then
    validate_compiler "$p"
    return $?
  fi
  for d in $ALLOWED_CC_DIRS; do
    cand="$d/$1"
    if [ -f "$cand" ] && [ -x "$cand" ]; then
      validate_compiler "$cand"
      return $?
    fi
  done
  return 1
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
trap '"$RM" -f "$TMP"' EXIT INT TERM

# -O2 only; no arch flags, so the host toolchain targets the host by default.
"$CC_BIN" -O2 -o "$TMP" "$SRC"
"$CHMOD" 0755 "$TMP"
"$MV" -f "$TMP" "$OUT"
trap - EXIT INT TERM

echo "build-peercred: built $OUT with $CC_BIN for $("$UNAME" -m)"
