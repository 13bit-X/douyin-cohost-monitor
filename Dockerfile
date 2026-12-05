FROM golang:1.26-bookworm AS collector-build

WORKDIR /collector
COPY collector/go.mod collector/go.sum ./
RUN go mod download
COPY collector/ ./
RUN CGO_ENABLED=0 go build -mod=readonly -trimpath -o /out/douyin-collector .

FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    DOUYIN_COLLECTOR_PATH=/usr/local/bin/douyin-collector \
    DATA_DIR=/app/data \
    PORT=8080

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
    && ./node_modules/.bin/playwright install --with-deps --only-shell chromium \
    && mkdir -p /app/data \
    && chown node:node /app/data \
    && rm -rf /var/lib/apt/lists/* /root/.npm

COPY src ./src
COPY public ./public
COPY --from=collector-build /out/douyin-collector /usr/local/bin/douyin-collector
USER node
EXPOSE 8080
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/main.mjs"]
