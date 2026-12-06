FROM node:22-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends zip \
    git curl python3 python3-pip chromium ripgrep jq sudo \
    && rm -rf /var/lib/apt/lists/*
RUN npm install -g @anthropic-ai/claude-code
# Claude Code refuses --dangerously-skip-permissions as root, so use the built-in "node" user.
RUN echo "node ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/node
USER node
ENV HOME=/home/node CHROME_PATH=/usr/bin/chromium
WORKDIR /app
# Let the agent drive the same Chromium that the UI streams (CDP on 127.0.0.1:9222)
RUN claude mcp add --scope user playwright -- npx -y @playwright/mcp@latest --cdp-endpoint http://127.0.0.1:9222
COPY --chown=node:node server.js swarm.js roles.js ./
COPY --chown=node:node public ./public
USER root
COPY entrypoint.sh /entrypoint.sh
EXPOSE 3000
CMD ["/entrypoint.sh"]
