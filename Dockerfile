FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force && mkdir /data && chown node:node /data
COPY --from=build /app/dist/ ./dist/
COPY public/ ./public/
# Older installers checked out files under umask 077. Keep runtime assets
# owned by root but readable by node, including nested public directories.
RUN chmod -R a+rX package*.json dist public
EXPOSE 3100
VOLUME /data
ENV RIFF_DATA_DIR=/data
ENV RIFF_HOST=0.0.0.0
# Containers reach the server through a proxy on a private network.
ENV RIFF_TRUST_PROXY=uniquelocal
USER node
CMD ["node", "dist/index.js", "--port", "3100"]
