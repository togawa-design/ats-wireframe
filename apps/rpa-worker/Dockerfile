# Playwright公式イメージ: Chromium + 依存ライブラリ込み
# イメージの版は package.json の playwright（版を固定）と必ずそろえる。ずれるとブラウザが起動しない。
# 上げるときは両方を同時に変え、scripts/smoke-browser.js をイメージの中で実行して確かめる（Dependabot の対象外）
FROM mcr.microsoft.com/playwright:v1.64.0-jammy

WORKDIR /app

COPY package*.json ./
# lockfile どおりに入れる（npm install だと版が lockfile からずれることがある）
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY scripts/smoke-browser.js ./scripts/smoke-browser.js
RUN npm run build

ENV NODE_ENV=production
EXPOSE 8080

CMD ["node", "dist/server.js"]
