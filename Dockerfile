FROM node:24.23.0-bookworm-slim AS node-runtime
RUN node -e "require('fs').writeFileSync('/tmp/ca-certificates.crt', require('tls').rootCertificates.join('\n') + '\n')"

FROM node:24.23.0-bookworm-slim AS build
WORKDIR /home/node/app
COPY package*.json ./
RUN npm ci --no-audit --no-fund
COPY index.js LICENSE ./
COPY locales ./locales
COPY resources ./resources
COPY src ./src
COPY web ./web
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM jrottenberg/ffmpeg:9.0.2-ubuntu2404
ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
ENV DIZQUETV_BUILD_RUNTIME=project-managed DIZQUETV_CONTAINER=1
EXPOSE 8000
WORKDIR /home/node/app
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /tmp/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /home/node/app/node_modules ./node_modules
COPY --from=build /home/node/app/index.js ./index.js
COPY --from=build /home/node/app/package.json ./package.json
COPY --from=build /home/node/app/src ./src
COPY --from=build /home/node/app/resources ./resources
COPY --from=build /home/node/app/locales ./locales
COPY --from=build /home/node/app/web/public ./web/public
COPY --from=build /home/node/app/LICENSE ./LICENSE
COPY tools/hdhr-bridge.cjs tools/hdhr-media-server.cjs tools/weatherstar-capture.cjs ./tools/
ENTRYPOINT [ "/usr/local/bin/node", "index.js" ]
RUN ln -s /usr/local/bin/ffmpeg /usr/bin/ffmpeg
