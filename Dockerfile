# The server that Railway builds and runs (README, "Host it"). The Mac app doesn't use this.
FROM node:24-slim AS build
WORKDIR /app
# Electron is only for the Mac app.
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json vite.config.* ./
COPY src ./src
RUN npm run build

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src/main ./src/main
COPY src/server ./src/server
COPY prompts ./prompts
COPY skills ./skills
COPY --from=build /app/dist/renderer ./dist/renderer
CMD ["node", "src/server/server.js"]
