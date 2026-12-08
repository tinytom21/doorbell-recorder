FROM node:22-alpine

# ffmpeg saves the video; tzdata gives local times for file names (Home Assistant sets TZ).
RUN apk add --no-cache ffmpeg tzdata

WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts: skips downloading a second ffmpeg (ffmpeg-for-homebridge); the one above is used.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY src ./src
COPY public ./public

ENV NODE_ENV=production
EXPOSE 8099
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s CMD wget -qO- http://127.0.0.1:8099/api/health || exit 1
CMD ["node", "src/main.js"]
