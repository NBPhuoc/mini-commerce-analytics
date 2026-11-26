# Repository-root build context: docker build -f data/Dockerfile -t mec-dagster:local .
FROM ghcr.io/astral-sh/uv:0.13.10@sha256:a3ea1357342c1a4bf9a0c53a3deb1b55379aefa037338d8113d5771efa01774f AS uv
FROM python:3.12.16-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    UV_PROJECT_ENVIRONMENT=/workspace/data/.venv \
    PATH="/workspace/data/.venv/bin:${PATH}" \
    PYTHONPATH=/workspace/data/elt/src

COPY --from=uv /uv /uvx /usr/local/bin/
WORKDIR /workspace/data
COPY data/ /workspace/data/
ENTRYPOINT ["python", "/workspace/data/runtime.py"]
RUN uv sync --locked --no-dev --package mec-elt \
    && useradd --system --uid 10001 --create-home dagster \
    && mkdir -p /var/lib/dagster \
    && chown -R dagster:dagster /workspace/data /var/lib/dagster

USER dagster
EXPOSE 4000 3000
CMD ["dagster-daemon", "run"]
