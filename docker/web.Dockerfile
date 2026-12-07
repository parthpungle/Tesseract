# syntax=docker/dockerfile:1
# Ops console: a static Vite build served by unprivileged nginx on :8080.
# Build from the repository root:
#   docker build -f docker/web.Dockerfile \
#     --build-arg VITE_API_URL=https://api.example.com \
#     --build-arg VITE_AUTH_MODE=oidc \
#     --build-arg VITE_OIDC_AUTHORITY=https://auth.example.com \
#     --build-arg VITE_OIDC_CLIENT_ID=... \
#     -t tesseract-web .
#
# VITE_* values are compiled into the bundle (see apps/web/.env.example), so
# each environment gets its own image.

FROM node:22-slim AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm fetch
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --offline --frozen-lockfile --filter "@tesseract/web..."
ARG VITE_API_URL=""
ARG VITE_AUTH_MODE=oidc
ARG VITE_OIDC_AUTHORITY=""
ARG VITE_OIDC_CLIENT_ID=""
ARG VITE_OIDC_SCOPE="openid profile email"
ARG VITE_OIDC_AUDIENCE=""
ENV VITE_API_URL=${VITE_API_URL} \
    VITE_AUTH_MODE=${VITE_AUTH_MODE} \
    VITE_OIDC_AUTHORITY=${VITE_OIDC_AUTHORITY} \
    VITE_OIDC_CLIENT_ID=${VITE_OIDC_CLIENT_ID} \
    VITE_OIDC_SCOPE=${VITE_OIDC_SCOPE} \
    VITE_OIDC_AUDIENCE=${VITE_OIDC_AUDIENCE}
RUN pnpm --filter @tesseract/web build

FROM nginxinc/nginx-unprivileged:1.29-alpine
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
