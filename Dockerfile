# Cloud sync hub (docs/CLOUD-HUB.md). Only the collector runs here: no widget, no log scanning.
FROM node:24-slim
WORKDIR /app
COPY package.json ./
COPY collector ./collector
# AIUM_DATA_DIR must be a persistent volume (Railway: mount a volume at /data).
# AIUM_SYNC_TOKEN (a 32-byte base64url secret) is set as a service variable, never baked into the image.
ENV NODE_ENV=production AIUM_HUB_MODE=cloud AIUM_DATA_DIR=/data
CMD ["node", "--disable-warning=ExperimentalWarning", "collector/collector.mjs", "hub"]
