FROM node:24.23.0-bookworm-slim AS node-runtime

FROM node:24.23.0-bookworm-slim AS build
WORKDIR /home/node/app
COPY package*.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM jrottenberg/ffmpeg:9.0.2-ubuntu2404
EXPOSE 8000
WORKDIR /home/node/app
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=build /home/node/app /home/node/app
ENTRYPOINT [ "/usr/local/bin/node", "index.js" ]
RUN ln -s /usr/local/bin/ffmpeg /usr/bin/ffmpeg
