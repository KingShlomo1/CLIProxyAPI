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

## Features
- **Chat** with tool calls shown as readable cards ("edited index.html", "ran npm test"), markdown, code blocks with Copy, saved chats, Stop, suggestion chips, light and dark themes, and voice input where the browser supports it.
- **Swarm**: one goal, a lead agent plans 2-6 sub-tasks, workers run as separate Claude Code processes in their own folders under `swarm/<id>/`, and the lead merges the result. Tasks can depend on earlier ones (a reviewer waits for the coder). Each card has Stop and Retry. Workers share a pool of `MAX_PARALLEL` slots.
- **Files**: tap to preview, download one file, or download the whole workspace as a zip.
- **Live preview**: shows any HTML page the agent built, in a sandboxed frame.
- **Take-over browser**: tap the live browser to click, and type or press keys, for example to log in for it. Needs the browser on.
- **Plans**: scheduled tasks (daily at a time, or every N minutes), run while the server is awake.
- **Notifications**: set `NTFY_TOPIC` and subscribe to that topic in the ntfy app for phone push when long tasks, swarms and schedules finish (the message never contains task content). The page can also raise a browser notification while it is open.

## Settings (environment variables)
| Variable | Default | Meaning |
|---|---|---|
| `MAX_PARALLEL` | 2 (1 if `NO_BROWSER`) | Claude processes at once. Each needs roughly 300-500 MB of RAM. |
| `TOKEN_BUDGET` | 3000000 | Workers stop starting after this many tokens since server start. |
| `NTFY_TOPIC` | none | ntfy.sh topic for push notifications. |
| `NO_BROWSER` | unset | Set to 1 to turn the browser off. |

Swarms realistically need the paid plan: several Claude processes plus Chromium don't fit in 512 MB. Swarm boards and plans live in memory or on the workspace disk, so without a disk they reset when the server restarts.

## More features
- **Roles**: Coder, Researcher, Designer, Writer, Ops. Pick one per chat; in a swarm the lead picks one per worker. Each adds its own instructions.
- **Plan first**: the agent replies with a short plan (no tools). Approve runs it; Edit puts the plan in the box for you to change.
- **Memory**: `.agent/memory.md` per space. The agent reads it at the start of every task and updates it; edit it in the Memory tab.
- **Self-check**: after a task with 5 or more steps, a second agent reviews the result and posts its findings.
- **Skills and templates**: six built-in starters plus your own saved instruction packs, one tap each.
- **Spaces**: separate folders, memory and chat history per space.
- **Attachments**: attach, paste or drop images, PDFs and spreadsheets; they land in `uploads/` and the agent is told to read them.
- **Secrets vault**: stored under `.agent/secrets.json` (mode 600) and passed to the agent as environment variables. Values are masked in output and the log, but an agent that is told to leak a key could still leak it in an encoded form, so only store keys you are comfortable giving the agent.
- **Share links**: read-only links to one file or folder, expiring after 7 days, served in a sandbox with no access to the app. Revoke any time.
- **Webhook**: POST `{"prompt":"..."}` to the secret URL in More to queue a task (30 per hour max).
- **Limits**: per-task step and minute caps (defaults 150 steps, 30 minutes; set `MAX_STEPS` and `MAX_MINUTES`).
- **Kill switch**: stops every running agent and locks the app (survives restarts) until you unlock.
- **Audit log**: every tool call the agents make, searchable, in the Log tab (`.agent/audit.jsonl`).
- **Also**: command palette (Cmd/Ctrl+K), timeline replay, pinned replies and files, usage chart, mascot moods, finish sound with a mute switch, and installable full-screen app (add to Home Screen).

Not built yet: Gmail/Calendar/GitHub connectors (each needs its own sign-in and an approval step before it sends or changes anything), multiple user logins (each person would need their own Claude subscription and their own agent home), and web push (use ntfy for now).

## The hive
The Swarm tab shows a pixel field. The hive is home base and the queen is the lead agent (the mascot is her sidekick). Each sub-task is a hive with a health bar and one bee. A flying bee is working, a hovering one is waiting, a bee on its back beside a red hive has failed, and a finished task turns into a honey pot you can tap for its result. Tap any bee, hive or pot for the full card with live tool calls, Stop and Retry. The cards below the field stay as the detailed view.

The bar is an estimate. The agent cannot know how far along it is, so the bar drops with each tool call and only empties when the task is done.

**Hatch a bee** saves your own worker (name, job, colour, instructions, worker or drone). The lead sees your bees when it plans and can assign them by name; tap a bee chip to leave it out of the next swarm. Drones are for quick jobs and are capped at 30 steps and 5 minutes. Bees only write to their own folder under `swarm/<id>/`.
