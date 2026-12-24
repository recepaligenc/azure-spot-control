#!/bin/sh
# Shared decode helper (sourced by each wrapper): exports every KEY_B64= line of $1 as plain KEY.
# base64 round-trip = NO shell interpretation of the value (quotes/$/backticks all safe — plan §6).
# Parsing notes (codex V3-B1): the line is split on the FIRST '=' only via ${var%%=*}/${var#*=} — an
# IFS-based read would strip the base64 '=' padding. Decode failure is FATAL (never a silently-empty
# secret). The decoded value keeps trailing newlines via the printf-x sentinel; the FIELD SOURCES here
# cannot contain newlines by construction anyway (adopted compose-env lines are single-line; generated
# values are base64-alphabet — plan §6 contract bound, codex V3-B2).
kc_decode() {
  d_file=$1
  [ -r "$d_file" ] || { echo "FATAL: env file $d_file missing/unreadable — keycloak-env must run first" >&2; exit 1; }
  while IFS= read -r d_line || [ -n "$d_line" ]; do
    case "$d_line" in
      *_B64=*)
        d_key=${d_line%%=*}
        d_val=${d_line#*=}
        if ! d_plain=$(printf '%s' "$d_val" | base64 -d && printf x); then
          echo "FATAL: base64 decode failed for $d_key" >&2
          exit 1
        fi
        d_plain=${d_plain%x}
        export "${d_key%_B64}=$d_plain"
        ;;
    esac
  done < "$d_file"
}
