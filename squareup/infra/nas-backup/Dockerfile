# Toolchain for the NAS backup and restore drill (#401). Node for the scripts, the
# PostgreSQL 17 client for pg_dump / pg_dumpall / psql, curl for the drill's serve check.
# No code and no secrets in the image: the code is bind-mounted from the deployed
# snapshot and the secrets come from a root-only env file at run time.
FROM node:22-bookworm
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl gnupg; \
    install -d /usr/share/postgresql-common/pgdg; \
    curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc; \
    echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends postgresql-client-17; \
    rm -rf /var/lib/apt/lists/*; \
    pg_dump --version
