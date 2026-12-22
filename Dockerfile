# Backup/verify worker: Bun + pg_dump/pg_restore for every supported
# Postgres major (14-19, matching Neon's range). pg_dump refuses servers
# newer than itself, so clients are bundled side by side from PGDG and
# src/worker/pgtools.ts selects per server version. Cloudflare Workers
# cannot run native pg tools, so this runs as a container.
FROM oven/bun:1-debian
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
  && install -d /usr/share/postgresql-common/pgdg \
  && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
       -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
  && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt trixie-pgdg main" \
       > /etc/apt/sources.list.d/pgdg.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends \
       postgresql-client-14 postgresql-client-15 postgresql-client-16 \
       postgresql-client-17 postgresql-client-18 postgresql-client-19 \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --production --frozen-lockfile || bun install --production
COPY src ./src
COPY tsconfig.json ./
USER bun
# Secrets arrive as environment variables at run time (from Envi), never baked in.
CMD ["bun", "run", "src/worker/main.ts"]
