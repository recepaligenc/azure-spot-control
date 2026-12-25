# Installation ticket (OSS-P2-005, wave 3) — sourced by bootstrap.sh and by the secret-store start script.
#
# A NEW installation is authorised by a ticket, never by a setting: `docker compose run --rm bootstrap` writes one
# into the small volume `install-state` only when the project's data volumes are empty. The start scripts then
# record their progress on it:
#   authorised  → bootstrap ran; nothing is initialised yet
#   store-done  → the secret store is initialised and seeded; the database may be initialised now
#   complete    → the database is initialised; from here on an EMPTY store or database means a lost volume
# The ticket holds no secret: an installation id (32 hex characters) and the stage.
# The file is DATA: it is parsed line by line, never executed.
TICKET_DIR=/install-state
TICKET_FILE=$TICKET_DIR/ticket

valid_installation_id() { # <value>
  case "$1" in ''|*[!0-9a-f]*) return 1 ;; esac
  [ "${#1}" -eq 32 ]
}

# Sets TICKET_ID and TICKET_STAGE; both are empty when there is no ticket. A ticket that cannot be understood stops
# the caller: guessing a stage could initialise an empty volume beside lost data.
ticket_read() {
  TICKET_ID=; TICKET_STAGE=
  [ -d "$TICKET_DIR" ] || { echo "  FATAL: $TICKET_DIR is not mounted — compose wiring broken"; exit 1; }
  [ -e "$TICKET_FILE" ] || return 0
  TICKET_ID=$(sed -n 's/^INSTALLATION_ID=//p' "$TICKET_FILE")
  TICKET_STAGE=$(sed -n 's/^STAGE=//p' "$TICKET_FILE")
  if ! valid_installation_id "$TICKET_ID"; then
    echo "  FATAL: the installation ticket ($TICKET_FILE) has no valid installation id — nothing was changed"; exit 1
  fi
  case "$TICKET_STAGE" in
    authorised|store-done|complete) ;;
    *) echo "  FATAL: the installation ticket ($TICKET_FILE) has an unknown stage — nothing was changed"; exit 1 ;;
  esac
}

# <installation id> <stage> — written to a temporary file and moved into place, so a reader never sees half a ticket.
# Owner uid 999 (the database image's user): the database start script records the last stage.
ticket_write() {
  valid_installation_id "$1" || { echo "  FATAL: refusing to write a ticket without a valid installation id"; exit 1; }
  tw_tmp="$TICKET_DIR/.ticket.tmp"
  printf 'INSTALLATION_ID=%s\nSTAGE=%s\n' "$1" "$2" > "$tw_tmp"
  chown 999:0 "$tw_tmp"
  chmod 0660 "$tw_tmp"
  mv -f "$tw_tmp" "$TICKET_FILE"
  TICKET_ID=$1; TICKET_STAGE=$2
}
