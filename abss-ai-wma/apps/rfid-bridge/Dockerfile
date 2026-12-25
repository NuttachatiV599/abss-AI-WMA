FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY apps/rfid-bridge/src apps/rfid-bridge/src
CMD ["node", "apps/rfid-bridge/src/main.ts", "/app/config.json"]
