FROM postgres:17@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9 AS build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential postgresql-server-dev-17
WORKDIR /build
COPY packages/db/migrations/0001/Makefile packages/db/migrations/0001/request-identity.c ./
RUN make PG_CFLAGS=-Werror

FROM postgres:17@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9
COPY --from=build /build/request-identity.so /usr/lib/postgresql/17/lib/request-identity.so
RUN install -d -o postgres -g postgres -m 0700 /backups /backups/wal
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["postgres","-c","shared_preload_libraries=request-identity"]
