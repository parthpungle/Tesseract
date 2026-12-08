# syntax=docker/dockerfile:1
# API or worker image. Build from the repository root:
#   docker build -f docker/node.Dockerfile --build-arg APP=api    -t tesseract-api .
#   docker build -f docker/node.Dockerfile --build-arg APP=worker -t tesseract-worker .
#
# The apps run TypeScript directly with tsx (no build step), so the image is
# the workspace source plus production dependencies of the app and the
# workspace packages it uses. The API image also runs the database
# migrations (see infra/terraform: the migrate job).

FROM node:22-slim AS deps
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable
WORKDIR /repo
# Lockfile first: the dependency download layer survives source changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm fetch --prod
COPY . .
ARG APP=api
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --offline --frozen-lockfile --prod --filter "@tesseract/${APP}..."

FROM node:22-slim
ARG APP=api
# server.ts for the API, main.ts for the worker.
ARG ENTRY=src/server.ts
ARG APP_VERSION=dev
ENV NODE_ENV=production \
    APP_VERSION=${APP_VERSION} \
    ENTRY=${ENTRY} \
    PORT=8080
WORKDIR /app
COPY --from=deps --chown=node:node /repo /app
WORKDIR /app/apps/${APP}
USER node
EXPOSE 8080
CMD ["sh", "-c", "exec node_modules/.bin/tsx \"$ENTRY\""]
