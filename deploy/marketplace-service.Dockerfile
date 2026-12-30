# marketplace-service, built from the repo root (it imports workspace packages).
# node:22-slim, not alpine: better-sqlite3 ships glibc prebuilds.
FROM node:22-slim AS builder
WORKDIR /repo
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate
COPY . .
RUN pnpm install --frozen-lockfile --filter "@solarpunk/marketplace-service..."
RUN pnpm --filter "@solarpunk/marketplace-service..." build
RUN pnpm --filter @solarpunk/marketplace-service deploy --prod /out

FROM node:22-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=builder /out ./
EXPOSE 3100
CMD ["node", "dist/index.js"]
