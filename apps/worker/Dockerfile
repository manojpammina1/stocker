FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

# Create a dedicated virtual environment inside the container.
RUN python3.12 -m venv /app/.venv
ENV PATH="/app/.venv/bin:$PATH"

COPY requirements.txt /app/requirements.txt
RUN pip install --upgrade pip && pip install -r /app/requirements.txt

RUN useradd --uid 1000 --create-home --shell /bin/bash worker
COPY --chown=worker:worker . /app

ARG WORKER_REVISION=unknown
ENV STOCKER_IMAGE_SHA=$WORKER_REVISION

USER worker

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD python -c "import os, urllib.request; urllib.request.urlopen(f'http://127.0.0.1:{os.getenv(\"PORT\", \"8000\")}/ready')"

CMD ["sh", "-c", "uvicorn main:app --host 0.0.0.0 --port ${PORT:-8000}"]
