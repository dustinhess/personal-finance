FROM docker.io/library/node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS runtime
FROM docker.io/library/alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e

# Keep the existing volume UID/GID. Only Node is needed from the toolchain image.
RUN apk --no-cache upgrade && apk add --no-cache libstdc++ tzdata \
    && addgroup -g 1000 node && adduser -D -u 1000 -G node node
COPY --from=runtime /usr/local/bin/node /usr/local/bin/node

WORKDIR /app

# Copy only the self-contained build artifacts, PWA icons, and package metadata.
COPY dist/server.mjs dist/app.html ./dist/
COPY assets/logo.svg assets/apple-touch-icon.png assets/icon-512.png ./assets/
COPY package.json ./
# Run on the host: `podman cp <container>:/app/backup.sh .`
COPY backup.sh restore.sh ./

ENV NODE_ENV=production \
    PF_DATA_DIR=/data \
    PF_HTTP_HOST=0.0.0.0 \
    PF_HTTP_PORT=3847

RUN mkdir -p /data && chown node:node /data && chmod 700 /data

USER node

EXPOSE 3847

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PF_HTTP_PORT || 3847) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/server.mjs", "--http"]
