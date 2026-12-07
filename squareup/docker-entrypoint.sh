#!/bin/sh
# Self-host entrypoint (SQ-994): prepare the database, mint a certificate on
# the first start, then serve https. Each step is idempotent, so a restart
# re-runs them harmlessly. Nothing here ever listens on plain http (#261).
set -e

TLS_DIR="${SQUAREUP_TLS_DIR:-/app/tls}"
HOST="${SQUAREUP_HOST:-localhost}"
mkdir -p "$TLS_DIR"
if [ ! -s "$TLS_DIR/cert.pem" ] || [ ! -s "$TLS_DIR/key.pem" ]; then
  # Self-signed, 10 years, SAN for the configured host (DNS or IP) plus
  # localhost. Browsers warn once until it is trusted; that is the install
  # default. A real certificate placed in the volume replaces it.
  case "$HOST" in
    *[!0-9.]*) SAN="DNS:$HOST,DNS:localhost,IP:127.0.0.1" ;;
    *)         SAN="IP:$HOST,DNS:localhost,IP:127.0.0.1" ;;
  esac
  echo "[squareup] minting self-signed certificate for $HOST"
  openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 \
    -subj "/CN=$HOST/O=SquareUP self-host" -addext "subjectAltName=$SAN" \
    -keyout "$TLS_DIR/key.pem" -out "$TLS_DIR/cert.pem" >/dev/null 2>&1
  chmod 600 "$TLS_DIR/key.pem"
fi
echo "[squareup] certificate: $(openssl x509 -in "$TLS_DIR/cert.pem" -noout -fingerprint -sha256 | sed 's/^.*=//')"

# with-caver profile (#247): caver-ca-init writes the eval Caver's self-signed
# gateway cert to a shared volume once Caver is healthy. Picked up here as
# CAVER_GATEWAY_CA_PEM_B64 if not already set in the environment; a plain
# self-host install never has this file (the volume mount is harmless when the
# `caver` profile is not used), so this is a no-op there. Caver's own startup
# takes minutes, well past this app's first boot, so a fresh `--profile caver
# up` will not have the CA yet; a `docker compose --profile caver restart app`
# after caver-wire finishes picks it up.
CAVER_CA_FILE="${SQUAREUP_CAVER_CA_FILE:-/app/caver-ca/caver-ca.b64}"
if [ -z "$CAVER_GATEWAY_CA_PEM_B64" ] && [ -s "$CAVER_CA_FILE" ]; then
  export CAVER_GATEWAY_CA_PEM_B64="$(cat "$CAVER_CA_FILE")"
  echo "[squareup] picked up Caver's CA from $CAVER_CA_FILE"
fi

echo "[squareup] bootstrap roles"
node scripts/self-host-bootstrap.mjs

echo "[squareup] migrate schema"
node scripts/migrate.mjs

echo "[squareup] seed admin"
node scripts/self-host-seed.mjs

echo "[squareup] starting https on port ${PORT:-3007}"
exec node scripts/self-host-server.mjs
