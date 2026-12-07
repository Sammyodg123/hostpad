FROM node:22-slim
# python3 + git so Python bots and git deploys work out of the box
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv python3-pip git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY . .
ENV HOSTPAD_DATA_DIR=/data
VOLUME /data
EXPOSE 8080
CMD ["node", "server.js"]
