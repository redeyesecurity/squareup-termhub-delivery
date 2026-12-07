# SquareUP self-hostable image (SQ-994). A customer runs this beside their own
# Caver, against their own Postgres. No license gate (Matt, 2026-09-15: ungated).
# Two stages: build the app, then a lean runtime with production deps only.

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# The build only needs these to exist, not to be real: no page is prerendered,
# so nothing connects to the database at build time (same as CI).
ENV SQUAREUP_DATABASE_URL=postgres://build:build@127.0.0.1:5432/build \
    SQUAREUP_SESSION_SECRET=build-only-not-a-real-secret \
    SQUAREUP_PUBLIC_URL=http://localhost:3007
RUN npm run build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
# openssl mints the self-signed certificate on the first start (#261).
RUN apt-get update && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*
# The server needs .next, next.config, public; the entrypoint scripts need
# scripts/ and db/. infra/ is the Caver shipping config (#247: the shippers
# sidecar imports infra/caver-config.mjs through scripts/lib/caver-collection.mjs).
# src/ is compiled into .next and is not copied.
COPY --from=build /app/.next ./.next
COPY public ./public
COPY next.config.js ./
COPY db ./db
COPY scripts ./scripts
COPY infra ./infra
COPY docker-entrypoint.sh ./
RUN chmod +x docker-entrypoint.sh
# https only: the app terminates TLS itself (scripts/self-host-server.mjs).
EXPOSE 3007
VOLUME ["/app/tls"]
CMD ["./docker-entrypoint.sh"]
