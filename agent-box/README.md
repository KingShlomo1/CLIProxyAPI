# Agent Box

A personal agent that runs Claude Code on your Claude Pro/Max subscription inside its own Docker "computer" (shell, files, browser, internet), with a web chat UI.

## Run
```bash
cp .env.example .env            # set AGENT_TOKEN to a long random string
docker compose build
# One-time login with your subscription (stored in the agent-home volume):
docker compose run --rm -it agent claude          # then run /login
docker compose up -d
```
Open http://localhost:3000 and enter your AGENT_TOKEN.

Headless alternative: run `claude setup-token` on any machine and put the result in `.env` as `CLAUDE_CODE_OAUTH_TOKEN`.

## Notes
- The agent runs with `--dangerously-skip-permissions`; the container is the safety boundary. Don't mount your home directory or host Docker socket into it.
- Everything it creates lives in `/home/node/workspace` (the `agent-workspace` volume), shown in the side panel.
- Conversations resume via Claude Code's session id, kept in your browser.
- For remote access, put Cloudflare Tunnel or Tailscale in front. Never expose port 3000 openly.
- Subscription use: this is for your own personal use. Don't share the login or offer it to others as a service. Anthropic's terms for subscriptions and automated use apply.

## Live browser view
The container runs a headless Chromium. The agent controls it through the Playwright MCP server (pre-registered in the image), and the side panel in the chat page shows a refreshing screenshot of it. The view is read-only. Set `NO_BROWSER=1` to disable it.

## Deploy as a web app (Render)
1. Run `claude setup-token` on any computer where you're logged into Claude, and copy the token.
2. In Render: New → Blueprint → pick this repo. It reads `render.yaml` (service in `agent-box/`).
3. When prompted, paste the token as `CLAUDE_CODE_OAUTH_TOKEN`. `AGENT_TOKEN` is generated for you; read it under the service's Environment tab.
4. Open the `onrender.com` URL and enter the `AGENT_TOKEN`.

Costs: the `standard` plan plus a 5 GB disk is a paid service. The chat is protected only by `AGENT_TOKEN`, so keep it long and secret.
