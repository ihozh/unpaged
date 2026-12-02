FROM eclipse-temurin:21-jre AS java
FROM node:24-bookworm-slim

COPY --from=java /opt/java/openjdk /opt/java/openjdk
ENV PATH="/opt/java/openjdk/bin:${PATH}"
ENV CSC311_CONTAINER=1
RUN apt-get update && apt-get install -y --no-install-recommends util-linux ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 student \
    && useradd --uid 10001 --gid 10001 --no-create-home student \
    && install -d -m 0755 /submission \
    && install -d -m 0700 -o 10001 -g 10001 /work

COPY runner.mjs /opt/runner.mjs
EXPOSE 8080 9090
ENTRYPOINT ["node", "/opt/runner.mjs"]
