# syntax=docker/dockerfile:1
# Alpine のバージョンを固定し、同梱する FFmpeg（GPL）の対応ソースを特定できるようにする
ARG NODE_IMAGE=node:24-alpine3.23

FROM ${NODE_IMAGE} AS base
WORKDIR /app
RUN apk add --no-cache ffmpeg

# 本番依存のみ
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# テスト実行用（compose.test.yaml / CI から使う）
FROM base AS test
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
CMD ["npm", "run", "test:integration"]

# 配布イメージ（既定のターゲット）
FROM base AS runtime
ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0
COPY --from=deps /app/node_modules ./node_modules
COPY package.json LICENSE THIRD_PARTY_LICENSES.md ./
COPY src ./src
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "src/index.ts"]
