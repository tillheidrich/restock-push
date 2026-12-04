# Pin the base image by digest for reproducible builds once you deploy it
# (docker buildx imagetools inspect node:24-alpine).
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
COPY test ./test
COPY config ./config
RUN npm run build && npm test

FROM node:24-alpine
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /app/dist/src ./dist/src
COPY --from=build /app/config ./config
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s CMD wget -qO- "http://127.0.0.1:${PORT}/health/ready" || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/src/main.js"]
