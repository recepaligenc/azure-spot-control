#!/bin/sh
# ============================================================
# bootstrap (one-shot, run by hand ONCE per new installation):   docker compose run --rm bootstrap
#
# Authorises a NEW installation under this Compose project name. It looks at the three primary data volumes (secret
# store, database, sign-in server's database) and writes an installation ticket only when all three are empty.
# Without a ticket the start scripts initialise nothing, so neither an update of an older installation nor a lost
# volume can silently produce an empty installation beside (or instead of) existing data.
# It changes nothing but the ticket: the data volumes are mounted read-only, and it has no network.
# ============================================================
set -e
. /install/ticket.sh

echo "=== idlezero bootstrap ==="
ticket_read
if [ -n "$TICKET_ID" ]; then
  echo "This project already has an installation ticket (installation $TICKET_ID, stage: $TICKET_STAGE)."
  echo "Nothing was changed. Start the installation with: docker compose up -d"
  exit 1
fi

FOUND=
for pair in "secret-store:the secret store" "database:the database" "sign-in-database:the sign-in server's database"; do
  dir=/check/${pair%%:*}
  [ -d "$dir" ] || { echo "FATAL: $dir is not mounted — compose wiring broken"; exit 1; }
  if [ -n "$(ls -A "$dir" 2>/dev/null)" ]; then FOUND="$FOUND
  - ${pair#*:}"; fi
done
if [ -n "$FOUND" ]; then
  echo "REFUSED: this project name already holds data in:$FOUND"
  echo "bootstrap authorises only an EMPTY project, and nothing was changed."
  echo "  * To update an installation that ran under the name azure-spot-control: use scripts/idlezero-move (docs: README, \"Updating\")." # rename-keep
  echo "  * If this data belongs to an installation whose install-state volume was lost: start it normally (docker compose up -d);"
  echo "    the secret store's installation record restores the ticket."
  exit 1
fi

raw="$TICKET_DIR/.id.raw"
head -c 16 /dev/urandom > "$raw"
[ "$(wc -c < "$raw" | tr -d ' ')" = 16 ] || { rm -f "$raw"; echo "FATAL: could not read 16 random bytes — no ticket was written"; exit 1; }
ID=$(od -An -v -tx1 < "$raw" | tr -d ' \n')
rm -f "$raw"
chown 999:0 "$TICKET_DIR"
chmod 0770 "$TICKET_DIR"
ticket_write "$ID" authorised
echo "Authorised a new installation: $ID"
echo "Next: docker compose up -d   (see the README for the profiles)"
