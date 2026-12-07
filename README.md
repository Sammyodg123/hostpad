# HostPad

A self-hosted, Render-style cloud platform. Host **websites, web services, bots, background workers and cron jobs** from one dashboard on your own machine or VPS. No paid tiers, no limits, no database to install, **zero npm dependencies**.

## Features

| Render feature | HostPad |
|---|---|
| Static sites (CDN-style, gzip, SPA routing, custom 404) | yes |
| Web services (Node, Python, anything that listens on `$PORT`) | yes, with reverse proxy + WebSockets |
| Background workers (Telegram/Discord bots, queue consumers) | yes, auto-restart with backoff |
| Cron jobs (5-field cron, run-now, timeout) | yes |
| Deploy from zip upload / Git repo / starter template | yes |
| Auto-deploy webhook on git push (GitHub/GitLab) | yes |
| Auto-detect build + start commands (npm, pip, Procfile) | yes |
| Live logs (streaming), filter, history survives restarts | yes |
| Environment variables | yes (restarts service on save) |
| Persistent disk (`$HOSTPAD_DATA_DIR`) | yes, survives every deploy |
| Deploy history + one-click rollback | yes (last 5 releases kept) |
| Custom domains and `name.yourdomain.com` subdomains | yes |
| CPU / memory / uptime per service (Linux) | yes |
| Quick file editor | yes |
| API tokens for CI deploys | yes |
| Services come back after server reboot | yes |

## Run it (30 seconds)

Needs **Node.js 18+** (Python 3 and git are optional, needed only for Python apps and git deploys).

```bash
unzip hostpad.zip && cd hostpad
node server.js          # or ./start.sh   (Windows: start.bat)
```

Open **http://localhost:8080**, create your admin account, click **New**.
Try the *Telegram bot* or *Static website* template first to see it work end to end.

Run the self-test any time: `npm test` (boots a real server and checks 57 things).

## Hosting real websites and bots

### On a VPS (recommended)

1. Copy the folder to your server (e.g. `/opt/hostpad`), run it with the included `hostpad.service` (systemd) or Docker (`docker compose up -d`).
2. Pick a domain for your apps, e.g. `apps.example.com`, and create a **wildcard DNS A record** `*.apps.example.com` pointing at the server IP.
3. Start HostPad with:
   ```bash
   PORT=80 HOSTPAD_BASE_DOMAIN=apps.example.com node server.js
   ```
   (or put Caddy / nginx in front for HTTPS, see below). Every service is now at `https://<service-name>.apps.example.com`.
4. For a service's own domain (`www.mysite.com`), add it in the service's **Settings > Custom domains** and point that domain's A record at the server.

Without any DNS setup every service is also reachable at `http://your-server:8080/s/<service-name>/`.

### HTTPS

HostPad speaks plain HTTP. Put a TLS terminator in front. Easiest is Caddy with on-demand TLS:

```
# Caddyfile
{
    on_demand_tls { ask http://localhost:8080/api/state }
}
https:// {
    tls { on_demand }
    reverse_proxy localhost:8080
}
```

Then run HostPad with `HOSTPAD_PUBLIC_SCHEME=https`. Dashboard cookies become `Secure` automatically.

### Host HostPad on Render itself

`render.yaml` is included (Blueprint). It needs a paid instance with a persistent disk because deploys live on disk. A cheap VPS is simpler and cheaper.

## Deploying your code

**Zip upload.** Zip your project folder (a single wrapping folder is fine) and upload it on the *Deploys* tab, or from a terminal / CI:

```bash
curl -X PUT -H "Authorization: Bearer hp_yourtoken" \
     -H "Content-Type: application/octet-stream" \
     --data-binary @app.zip https://hostpad.example.com/api/services/<id>/deploy-zip
```

**Git.** Give a repo URL (private repos: `https://TOKEN@github.com/you/repo.git`). Add the webhook URL shown on the Deploys tab to GitHub for deploy-on-push.

### How start/build commands are detected

| Found in project | Build | Start |
|---|---|---|
| `package.json` | `npm install` (if it has dependencies), `npm run build` for static | `npm start`, else `main` or `index.js`/`server.js`/`app.js`/`bot.js` |
| `requirements.txt` | creates `.venv` and `pip install -r` | `main.py` / `app.py` / `bot.py` ... |
| `Procfile` | | the `web:` or `worker:` line |
| `start.sh` | | `sh start.sh` |

Always override in **Settings**. **Web services must listen on the `PORT` environment variable** on `0.0.0.0`.
**Bots/workers** just run; they need no port.

### Telegram bot example

1. Talk to `@BotFather`, create a bot, copy the token.
2. New service > Starter template > *Telegram bot (Node.js)*.
3. *Environment* tab: `BOT_TOKEN=<your token>` and Save. It restarts, and the logs show `Bot @yourbot is online`.

Discord, WhatsApp, Slack or any other bot works the same way: upload your project, set its tokens as environment variables.

## Configuration (environment variables for HostPad itself)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | port to listen on |
| `HOSTPAD_BASE_DOMAIN` | `localhost` | services live at `<name>.<this>` |
| `HOSTPAD_PUBLIC_SCHEME` | `http` | `https` if behind a TLS proxy |
| `HOSTPAD_PUBLIC_PORT` | auto | port shown in generated URLs (empty when on 80/443) |
| `HOSTPAD_DATA_DIR` | `./data` | all state: database, deploys, logs, disks. **Back this up.** |
| `HOSTPAD_ADMIN_USER` / `HOSTPAD_ADMIN_PASSWORD` | unset | create the admin automatically on first start |
| `HOSTPAD_MAX_UPLOAD_MB` | `200` | zip upload limit |
| `HOSTPAD_HOST` | `0.0.0.0` | bind address |

## Good to know (honest limits)

- **Not a sandbox.** Services run as the same OS user as HostPad. Only deploy code you trust, and run HostPad as a dedicated unprivileged user (or in Docker) on a shared server.
- Single machine: no multi-region, autoscaling or managed databases. For a database, deploy one yourself (or use SQLite in `$HOSTPAD_DATA_DIR`).
- Resource metrics need Linux (`/proc`); everything else works on macOS and Windows.
- Free/ephemeral hosts that wipe the disk on restart (e.g. Render's free tier) will lose your data; use a persistent volume.

## Project layout

```
server.js          HTTP server, REST API, host routing, startup/shutdown
lib/supervisor.js  process manager: spawn, restart with backoff, logs, cron, metrics
lib/deployer.js    zip/git/template deploys, build, releases, rollback
lib/serve.js       static file server + reverse proxy (HTTP + WebSocket)
lib/zip.js         dependency-free, zip-slip-safe unzip
lib/auth.js        scrypt passwords, sessions, API tokens, login rate limit
lib/db.js          JSON file store with atomic writes
public/            the dashboard (vanilla JS, no build step)
test/smoke.js      end-to-end self-test
```

MIT licensed. Have fun.
