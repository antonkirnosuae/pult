# syntax=docker/dockerfile:1.7
# TAS-1360: образ Пульта. Контекст сборки — корень монорепы:
#   docker build -f packages/pult/Dockerfile -t taskless-pult:pult-v0.1.0 .
# И сборка, и запуск — не от root; база живёт в томе /data.
FROM node:22-bookworm-slim AS base
ENV CI=true \
    HOME=/home/pult \
    PNPM_HOME=/app/.pnpm \
    PATH=/app/.pnpm:$PATH
RUN groupadd --gid 10001 pult \
 && useradd --uid 10001 --gid pult --create-home --shell /usr/sbin/nologin pult \
 && corepack enable \
 && mkdir -p /app /data \
 && chown pult:pult /app /data
WORKDIR /app
USER pult

FROM base AS deps
COPY --chown=pult:pult pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY --chown=pult:pult packages/pult/package.json ./packages/pult/
COPY --chown=pult:pult packages/icons/package.json ./packages/icons/
RUN corepack prepare pnpm@9.15.0 --activate \
 && pnpm install --filter @taskless/pult... --frozen-lockfile

FROM deps AS build
COPY --chown=pult:pult tsconfig.base.json ./
COPY --chown=pult:pult packages/pult ./packages/pult
COPY --chown=pult:pult packages/icons ./packages/icons
RUN pnpm --filter @taskless/pult build

FROM base AS runtime
ENV NODE_ENV=production \
    PULT_HOST=0.0.0.0 \
    PULT_PORT=3030 \
    PULT_WEB_DIR=/app/packages/pult/dist/web \
    PULT_DB_PATH=/data/pult.sqlite
COPY --from=build --chown=pult:pult /app/package.json /app/pnpm-workspace.yaml /app/pnpm-lock.yaml ./
COPY --from=build --chown=pult:pult /app/node_modules ./node_modules
COPY --from=build --chown=pult:pult /app/packages/pult/package.json ./packages/pult/package.json
COPY --from=build --chown=pult:pult /app/packages/pult/node_modules ./packages/pult/node_modules
COPY --from=build --chown=pult:pult /app/packages/pult/dist ./packages/pult/dist
# Сборщик серверов: Пульт отдаёт эти файлы по /probe/* команде установки.
COPY --chown=pult:pult packages/pult/probe ./packages/pult/probe
USER pult
VOLUME ["/data"]
EXPOSE 3030
CMD ["node", "packages/pult/dist/server/index.js"]
