# Opteryx Playground: FastAPI + a pool of opteryx-core worker processes.
# Python 3.14 is required: opteryx-core and rugo publish cp314 wheels only.
FROM python:3.14-slim AS builder
COPY --from=ghcr.io/astral-sh/uv:latest /uv /bin/
WORKDIR /build
COPY pyproject.toml ./
# opteryx-core comes from Artifact Registry ([tool.uv.sources] in pyproject.toml), which
# needs a token: pass one as a BuildKit secret, so it is never in a layer or the history -
#   GAR_TOKEN="$(gcloud auth print-access-token)" docker build --secret id=gar_token,env=GAR_TOKEN .
# Without it the install fails with a 401; it never falls back to PyPI.
RUN uv venv /opt/venv
# --compile-bytecode, and compileall for ./app below: without them every new instance
# compiles the Python it imports before it can serve.
RUN --mount=type=secret,id=gar_token,required=true \
    UV_INDEX_OPTERYX_WHEELS_USERNAME=oauth2accesstoken \
    UV_INDEX_OPTERYX_WHEELS_PASSWORD="$(cat /run/secrets/gar_token)" \
    uv pip install --no-cache --compile-bytecode --prerelease=allow --python /opt/venv/bin/python -r pyproject.toml

# mimalloc 3.x, as in opteryx-box: glibc and Debian's mimalloc 2 keep freed
# aggregation memory in per-thread arenas, and RSS climbs until an OOM kill.
FROM python:3.14-slim AS mimalloc
RUN apt-get update && apt-get install -y --no-install-recommends build-essential cmake
COPY vendor/mimalloc-3.3.2.tar.gz /tmp/
RUN echo "ca02384e007f46950598500dfaebde5ff9948c1d231f5a81b058799afa64bbbb  /tmp/mimalloc-3.3.2.tar.gz" | sha256sum -c - \
 && tar xzf /tmp/mimalloc-3.3.2.tar.gz \
 && cmake -S mimalloc-3.3.2 -B /mi -DCMAKE_BUILD_TYPE=Release \
      -DMI_BUILD_SHARED=ON -DMI_BUILD_STATIC=OFF -DMI_BUILD_OBJECT=OFF -DMI_BUILD_TESTS=OFF \
 && cmake --build /mi -j

FROM python:3.14-slim
# libgomp1: the draken/rugo native extensions need it.
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends libgomp1 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=mimalloc /mi/libmimalloc.so.3.3 /usr/local/lib/libmimalloc.so.3
COPY --from=builder /opt/venv /opt/venv

RUN useradd --create-home --shell /bin/bash playground
WORKDIR /home/playground
COPY app ./app
RUN /opt/venv/bin/python -m compileall -q app
COPY static ./static

ENV PATH="/opt/venv/bin:$PATH" \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH="/home/playground" \
    ALLOW_LOCAL_READS=0 \
    LD_PRELOAD="/usr/local/lib/libmimalloc.so.3" \
    MIMALLOC_PURGE_DELAY=100 \
    PORT=8080

USER playground
EXPOSE 8080
# One server process: it holds the rate limiter and owns the worker pool
# (PLAYGROUND_WORKERS engine processes, each killable at the deadline).
CMD exec python -m uvicorn app.main:service --host 0.0.0.0 --port ${PORT:-8080} --workers 1
