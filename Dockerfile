# WarehouseMapper: a single, dependency-free Node.js process.
FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data

WORKDIR /app
# No runtime dependencies to install: copy only what the server serves and runs.
COPY package.json ./
COPY server ./server
COPY public ./public
COPY docs ./docs

# App files stay owned by root but readable by everyone, whatever permissions they had on the
# host, so the app can run them but never change them. Data lives in a volume "node" owns.
RUN chmod -R a+rX,go-w /app && mkdir -p /data && chown node:node /data
# Run as the unprivileged "node" user.
USER node
VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/api/v1/health >/dev/null || exit 1

CMD ["node", "server/index.js"]
