#!/bin/sh
# Kept round-trip test for the wrapper decoder (codex V3-NB4) — run by scripts/verify.sh with the HOST shell;
# the same POSIX constructs run in the three consumer images (sh + base64 verified present in each).
set -e
DIR=$(mktemp -d); trap 'rm -rf "$DIR"' EXIT
. "$(dirname "$0")/decode-env.sh"

enc() { printf '%s' "$1" | base64 | tr -d '\n'; }
# 1) padding '=' + shell-special characters survive the round trip
V1='p@ss=word$`"'\''x'
printf 'A_B64=%s\nIGNORED=zz\n' "$(enc "$V1")" > "$DIR/kc.env"
( kc_decode "$DIR/kc.env"; [ "$A" = "$V1" ] || { echo "FAIL: padding/special round-trip"; exit 1; } )
# 2) embedded newline survives (sentinel)
V2=$(printf 'line1\nline2')
printf 'B_B64=%s\n' "$(printf '%s' "$V2" | base64 | tr -d '\n')" > "$DIR/kc.env"
( kc_decode "$DIR/kc.env"; [ "$B" = "$V2" ] || { echo "FAIL: newline round-trip"; exit 1; } )
# 3) malformed base64 → FATAL (subshell exits non-zero)
printf 'C_B64=!!!notbase64!!!\n' > "$DIR/kc.env"
if ( kc_decode "$DIR/kc.env" ) 2>/dev/null; then echo "FAIL: malformed base64 did not fail"; exit 1; fi
# 4) missing file → FATAL
if ( kc_decode "$DIR/nope.env" ) 2>/dev/null; then echo "FAIL: missing file did not fail"; exit 1; fi
echo "decode-env round-trip ok"
