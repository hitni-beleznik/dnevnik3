FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY packages/db/package.json packages/db/
COPY packages/domain/package.json packages/domain/
COPY packages/sync/package.json packages/sync/
RUN pnpm install --frozen-lockfile
COPY apps ./apps
COPY packages ./packages
COPY deploy/service-worker.mjs deploy/web.mjs deploy/static.mjs deploy/staff-supervisor.mjs deploy/
COPY tests/fixture.mjs tests/push-sink.mjs tests/
RUN pnpm --filter @dnevnik3/web exec next build --webpack && node deploy/service-worker.mjs && rm -rf apps/web/.next
RUN install -d -o node -g node -m 0700 /attestations
USER node
CMD ["node","deploy/web.mjs"]
