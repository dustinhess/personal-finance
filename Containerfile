FROM docker.io/library/node:22-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298 AS debian

# Apply available Debian fixes before assembling the runtime.
RUN apt-get update -o APT::Update::Error-Mode=any \
    && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends

# Use Debian 13 files only. The host backup and restore scripts need a shell,
# tar and a few coreutils inside the volume. Keep package metadata for Trivy.
RUN <<'EOF'
set -eu
root=/runtime
mkdir -p "$root/var/lib/dpkg" "$root/usr/share" "$root/tmp" "$root/home/node" "$root/data"
chmod 1777 "$root/tmp"
chmod 700 "$root/data"
chown node:node "$root/data" "$root/home/node"
bins="/bin/sh /usr/bin/test /usr/bin/cat /usr/bin/cp /usr/bin/mkdir /usr/bin/mv /usr/bin/rm /usr/bin/tar"
ldd /usr/local/bin/node $bins > /tmp/deps
libs=$(awk '$2 == "=>" && $3 ~ /^\// {print $3} $1 ~ /^\// && $2 ~ /^\(/ {print $1}' /tmp/deps | sort -u)
cp -L --parents /usr/local/bin/node $bins $libs /etc/os-release /etc/debian_version \
    /etc/passwd /etc/group /etc/nsswitch.conf /etc/localtime "$root"
cp -a /usr/share/zoneinfo "$root/usr/share/"
realpath $bins $libs > /tmp/files
dpkg-query -S $(cat /tmp/files) > /tmp/owners
dpkg-query -s base-files tzdata $(cut -d: -f1 /tmp/owners | sort -u) > "$root/var/lib/dpkg/status"
EOF

FROM scratch
COPY --from=debian /runtime/ /
ENV PATH=/usr/local/bin:/usr/bin:/bin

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

USER node

# Exercise the final filesystem on each architecture, including volume access.
RUN test -w /data && test -w /tmp && tar --version >/dev/null \
    && node --no-warnings -e "new (require('node:sqlite').DatabaseSync)(':memory:').close()"

EXPOSE 3847

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PF_HTTP_PORT || 3847) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/server.mjs", "--http"]
