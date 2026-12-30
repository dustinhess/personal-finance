FROM docker.io/library/node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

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
