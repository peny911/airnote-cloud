# syntax=docker/dockerfile:1

FROM node:24-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
# Cloudflare 部署与测试工具链（wrangler、workerd 等，约 190 MB，且仅提供 x64 / arm64 二进制）不参与 Node 镜像构建：
# 先从清单中移除，其余依赖仍按 package-lock.json 锁定的版本安装。
RUN npm pkg delete devDependencies.wrangler "devDependencies.@cloudflare/vitest-plugin" "devDependencies.@cloudflare/workers-types" \
 && npm install --no-audit --no-fund

COPY tsconfig.json tsconfig.server.json vite.config.ts index.html ./
COPY public ./public
COPY src ./src
RUN npm run build

FROM node:24-slim AS runner
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3100 \
    DB_PATH=/app/data/airnote.db \
    UPLOADS_DIR=/app/data/uploads \
    SESSION_TTL_DAYS=14 \
    COOKIE_SECURE=auto \
    TRUST_PROXY=true

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY --from=builder /app/dist ./dist
RUN mkdir -p /app/data/uploads

EXPOSE 3100

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3100/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server/server/index.js"]
