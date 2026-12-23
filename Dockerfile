FROM node:22-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist/ ./dist/
COPY public/ ./public/
EXPOSE 3100
VOLUME /data
ENV SPEC_COLLAB_DATA_DIR=/data
ENV RIFF_HOST=0.0.0.0
# Containers reach the server through a proxy on a private network.
ENV RIFF_TRUST_PROXY=uniquelocal
CMD ["node", "dist/index.js", "--port", "3100"]
