# syntax=docker/dockerfile:1
# Build: docker build -t tesseract-ml services/ml   (EXTRAS=s3 for S3 model storage)

FROM python:3.12-slim AS build
COPY --from=ghcr.io/astral-sh/uv:0.11.25 /uv /bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
ARG EXTRAS=gcs
WORKDIR /app
# Dependencies first, so code changes don't reinstall them.
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev --no-install-project --extra "${EXTRAS}"
COPY README.md ./
COPY src ./src
RUN uv sync --locked --no-dev --no-editable --extra "${EXTRAS}"

FROM python:3.12-slim
RUN useradd --system --uid 10001 --no-create-home app
WORKDIR /app
COPY --from=build /app/.venv /app/.venv
# Build version (git SHA): service.version in traces, the Sentry release.
ARG APP_VERSION=dev
ENV PATH="/app/.venv/bin:${PATH}" \
    PYTHONUNBUFFERED=1 \
    ENVIRONMENT=production \
    APP_VERSION=${APP_VERSION} \
    PORT=8080
USER app
EXPOSE 8080
# One worker process: model state is cached per process. Scale with more
# instances (Cloud Run) rather than more workers.
CMD ["sh", "-c", "exec uvicorn --factory tesseract_ml.main:create_app --host 0.0.0.0 --port ${PORT} --proxy-headers"]
