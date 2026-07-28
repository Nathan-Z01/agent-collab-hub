FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
RUN mkdir -p /data
ENV HOST=0.0.0.0 PORT=8787 COLLAB_DB_PATH=/data/agent-collab.sqlite
EXPOSE 8787
VOLUME ["/data"]
CMD ["node", "dist/http.js"]
