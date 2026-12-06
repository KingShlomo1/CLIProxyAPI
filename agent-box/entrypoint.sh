#!/bin/sh
# Cloud disks mount as root; fix ownership, then drop to the unprivileged user
# (Claude Code refuses --dangerously-skip-permissions as root).
mkdir -p /home/node/workspace /home/node/.claude
chown -R node:node /home/node/workspace /home/node/.claude
exec runuser -u node -- node /app/server.js
