# E2E・手元の開発用の PostgreSQL。本番の Cloud SQL と同じく pg_bigm を使えるようにする（ADR-0002）。
# 版を固定したソースを取り、チェックサムを確かめてからビルドする。ビルドの道具は最終のイメージに残さない。
# pg_bigm の版は kanshi の台帳で決める。変えるときは版とチェックサムを一緒に変える。
ARG PG_MAJOR=16
FROM postgres:${PG_MAJOR}-bookworm AS build
ARG PG_MAJOR
ARG PG_BIGM_VERSION=1.2-20250903
ARG PG_BIGM_SHA256=4d4fb48161e3f9e99207851299379c83b3e5d1d3c1a07c35f6a3153d577b3142
RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential ca-certificates curl "postgresql-server-dev-${PG_MAJOR}" \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN curl -fsSL -o pg_bigm.tar.gz "https://github.com/pgbigm/pg_bigm/archive/refs/tags/v${PG_BIGM_VERSION}.tar.gz" \
  && echo "${PG_BIGM_SHA256}  pg_bigm.tar.gz" | sha256sum -c - \
  && tar xzf pg_bigm.tar.gz --strip-components=1 \
  && make USE_PGXS=1 \
  && make USE_PGXS=1 install DESTDIR=/out

FROM postgres:${PG_MAJOR}-bookworm
COPY --from=build /out/ /
