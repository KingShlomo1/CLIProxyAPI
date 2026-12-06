FROM node:22-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends \
    git curl python3 python3-pip chromium ripgrep jq sudo \
    && rm -rf /var/lib/apt/lists/*
RUN npm install -g @anthropic-ai/claude-code
# Claude Code refuses --dangerously-skip-permissions as root, so use the built-in "node" user.
RUN echo "node ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/node
USER node
ENV HOME=/home/node CHROME_PATH=/usr/bin/chromium
WORKDIR /app
COPY --chown=node:node server.js ./
COPY --chown=node:node public ./public
RUN mkdir -p /home/node/workspace /home/node/.claude
EXPOSE 3000
CMD ["node", "server.js"]
