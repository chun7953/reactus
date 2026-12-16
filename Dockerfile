# Node.js 24 LTS の固定バージョンを使用
FROM node:24.20.0-slim AS runtime-deps
WORKDIR /app

# lockfileに従って本番依存関係だけをインストールする。
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

# ビルドツールとnpmの一時キャッシュはこのステージに限定する。
FROM runtime-deps AS admin-build
COPY public ./public
RUN npm run build:admin

FROM runtime-deps AS runtime
COPY . .
COPY --from=admin-build /app/public/admin.bundle.js /app/public/admin.bundle.js
COPY --from=admin-build /app/public/admin-enhancements.bundle.js /app/public/admin-enhancements.bundle.js

CMD ["node", "src/index.js"]
