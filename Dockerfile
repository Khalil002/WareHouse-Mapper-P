# WarehouseMapper: one Node.js process. Its data lives in PostgreSQL (see docker-compose.yml).
FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=8080

WORKDIR /app
# The only runtime dependency is the PostgreSQL driver.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY server ./server
COPY public ./public
COPY docs ./docs

# App files stay owned by root but readable by everyone, whatever permissions they had on the
# host, so the app can run them but never change them.
RUN chmod -R a+rX,go-w /app
# Run as the unprivileged "node" user.
USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/api/v1/health >/dev/null || exit 1

CMD ["node", "server/index.js"]
