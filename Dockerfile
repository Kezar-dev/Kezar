FROM node:22-slim AS base
WORKDIR /app
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/connectors/package.json packages/connectors/package.json
COPY packages/mcp-proxy/package.json packages/mcp-proxy/package.json
COPY packages/sdk/package.json packages/sdk/package.json
COPY packages/ui/package.json packages/ui/package.json

RUN pnpm install --frozen-lockfile

COPY packages ./packages
COPY kezar.yaml ./kezar.yaml

RUN pnpm build && mkdir -p /data && chown -R node:node /app /data

USER node
ENV NODE_ENV=production
ENV HOME=/data
ENV KEZAR_DB_PATH=/data/kezar.db
ENV KEZAR_TOKEN_PATH=/data/daemon.token

EXPOSE 4310 4311

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4310/v1/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["pnpm", "exec", "tsx", "packages/core/src/cli.ts", "up", "--config", "/app/kezar.yaml"]
