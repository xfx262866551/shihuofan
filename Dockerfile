# syntax=docker/dockerfile:1
# Multi-stage build: Debian slim (glibc) so sharp prebuilt native binaries work without musl issues.
FROM node:22-bookworm-slim AS base
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
ENV PNPM_HOME=/pnpm
ENV PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /app

FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.test.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/adapters/package.json packages/adapters/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/providers/package.json packages/providers/package.json
RUN corepack prepare pnpm@12.31.0 --activate ; pnpm install --frozen-lockfile
COPY packages packages
COPY apps apps
RUN pnpm -r build

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app /app
# Noto Sans (Latin+Vietnamese) and Noto Sans Thai subparts are baked into the system fontconfig path
# so sharp/librsvg can render vi/th/ms/fil/en overlays without a network fetch at runtime.
RUN apt-get update && apt-get install -y --no-install-recommends fontconfig \
  && mkdir -p /usr/share/fonts/truetype/noto \
  && cp /app/packages/providers/assets/fonts/*.ttf /usr/share/fonts/truetype/noto/ \
  && fc-cache -f \
  && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /app/data/generated-assets ; chown -R node:node /app/data
USER node
EXPOSE 3001 5173
CMD ["node", "apps/api/dist/main.js"]
