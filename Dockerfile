FROM node:20-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY server ./server
COPY app ./app
ENV NODE_ENV=production
# Render PORT env deta hai; server usi par 0.0.0.0 bind karta hai.
CMD ["node", "server/server.js"]
