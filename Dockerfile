# Backup/verify worker: Bun + pg_dump/pg_restore. Cloudflare Workers cannot
# run native pg tools, so this runs as a container (small VPS for MVP).
FROM oven/bun:1-debian
RUN apt-get update \
  && apt-get install -y --no-install-recommends postgresql-client ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --production --frozen-lockfile || bun install --production
COPY src ./src
COPY tsconfig.json ./
USER bun
# Secrets arrive as environment variables at run time (from Envi), never baked in.
CMD ["bun", "run", "src/worker/main.ts"]
