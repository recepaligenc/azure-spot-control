#!/usr/bin/env bash
# GW-11 — ATOMIC split-domain activation (design/ARCH-GATEWAY-KEYCLOAK.md; owner rule 2026-07-07:
# web and gateway on DIFFERENT domains). Run AFTER the two owner prerequisites:
#   1. hosts entry:  echo '127.0.0.1 api-local.spotcontrol.example' | sudo tee -a /etc/hosts
#   2. NPM proxy host (admin UI :81): api-local.spotcontrol.example → forward http://spot-gateway:6210,
#      custom SSL cert = ~/certs/api-local.spotcontrol.example/{fullchain.pem,key.pem} (already minted by mkcert)
# PREFLIGHT fails closed on both, so running it early is harmless. Re-runnable (idempotent).
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$PATH"

API_DOMAIN="${1:-api-local.spotcontrol.example}"
APP_DOMAIN="$(grep '^APP_DOMAIN=' .env | cut -d= -f2)"
OLD_ISS="https://${APP_DOMAIN}/auth/realms/spot"
NEW_ISS="https://${API_DOMAIN}/auth/realms/spot"

fail() { echo "✗ $1" >&2; exit 1; }

echo "▶ preflight"
getent hosts "$API_DOMAIN" >/dev/null || fail "'$API_DOMAIN' does not resolve — add the /etc/hosts entry (step 1)"
curl -sk --max-time 8 -o /dev/null "https://$API_DOMAIN/" || fail "the edge does not answer for $API_DOMAIN — create the NPM proxy host (step 2: forward → spot-gateway:6210, cert ~/certs/$API_DOMAIN/)"

echo "▶ .env: API_DOMAIN + VITE_GATEWAY_ORIGIN"
grep -q '^API_DOMAIN=' .env && sed -i "s|^API_DOMAIN=.*|API_DOMAIN=$API_DOMAIN|" .env || echo "API_DOMAIN=$API_DOMAIN" >> .env
grep -q '^VITE_GATEWAY_ORIGIN=' .env && sed -i "s|^VITE_GATEWAY_ORIGIN=.*|VITE_GATEWAY_ORIGIN=https://$API_DOMAIN|" .env || echo "VITE_GATEWAY_ORIGIN=https://$API_DOMAIN" >> .env

echo "▶ rebuild web (SPA now targets https://$API_DOMAIN) + recreate keycloak/config/gateway (issuer moves)"
docker compose --profile gateway build web gateway
docker compose --profile gateway up -d --force-recreate keycloak keycloak-config gateway web

echo "▶ identity links: iss $OLD_ISS → $NEW_ISS (the issuer IS half of the identity key, §3.2)"
# SEC-P1-006: the database needs a login. The administrator password is mounted only into the db-init service, so
# the write runs there (as-root.js logs in from the mounted file; no password is typed or printed).
docker compose run --rm -T --entrypoint mongosh db-init --quiet --norc "mongodb://127.0.0.1:27017/admin?directConnection=true" \
  --eval 'load("/init/as-root.js")' \
  --eval "print('updated:', db.getSiblingDB(process.env.MONGO_DB || 'spotctl').idp_identities.updateMany({iss:'$OLD_ISS'},{\$set:{iss:'$NEW_ISS'}}).modifiedCount)"

echo "▶ waiting for keycloak + gateway health"
for i in $(seq 1 60); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' azure-spot-control-keycloak-1 2>/dev/null)" = healthy ] &&
  [ "$(docker inspect -f '{{.State.Health.Status}}' azure-spot-control-gateway-1 2>/dev/null)" = healthy ] && break
  sleep 5
done

echo "▶ smoke"
curl -sk -o /dev/null -w "  discovery (new issuer): %{http_code}\n" "https://$API_DOMAIN/auth/realms/spot/.well-known/openid-configuration"
curl -sk -o /dev/null -w "  /session/csrf:          %{http_code}\n" "https://$API_DOMAIN/session/csrf"
curl -sk -o /dev/null -w "  /auth/admin (blocked):  %{http_code}\n" "https://$API_DOMAIN/auth/admin/master/console"
curl -sk -o /dev/null -w "  web SPA (app domain):   %{http_code}\n" "https://$APP_DOMAIN/"
curl -sk "https://$API_DOMAIN/auth/realms/spot/.well-known/openid-configuration" | grep -q "\"issuer\":\"$NEW_ISS\"" \
  && echo "  issuer contract: ✓ $NEW_ISS" || fail "issuer mismatch — check keycloak hostname/env"
echo "✓ split-domain active: web=https://$APP_DOMAIN · gateway/api/auth=https://$API_DOMAIN"
