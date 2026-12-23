# Deploying to Railway

This guide walks through deploying ASOP Terminal to [Railway](https://railway.com).
The project splits into two Railway services:

| Service     | Dockerfile            | Purpose                                        |
| ----------- | --------------------- | ---------------------------------------------- |
| **api-web** | `apps/api/Dockerfile` | Express API + compiled React SPA (same origin) |
| **bot**     | `apps/bot/Dockerfile` | Discord bot + internal HTTP trigger server     |

Both services share the same PostgreSQL database add-on.

---

## 1. Create a Railway project

1. Log in to [railway.com](https://railway.com) and click **New Project**.
2. Choose **Deploy from GitHub repo** and select this repository.
3. Railway will auto-detect the repo — **cancel** the default deployment for now; you will configure each service manually.

---

## 2. Add a PostgreSQL database

1. Inside the project, click **+ New** → **Database** → **PostgreSQL**.
2. Railway provisions a Postgres instance and automatically creates a `DATABASE_URL` variable you can reference with `${{Postgres.DATABASE_URL}}` in other services.

---

## 3. API + Web service

### 3a. Create the service

1. Click **+ New** → **GitHub Repo** (or **Empty Service** → connect repo).
2. In **Settings → Build** set:
   - **Build command** — leave empty (Dockerfile handles everything)
   - **Dockerfile path** → `apps/api/Dockerfile`
   - **Docker build context** → `.` (repo root)

Since there is no `railway.toml`, check **Settings → Build**: Builder
**Dockerfile** (auto-detected from the root `Dockerfile`), and **Settings →
Deploy**: Restart Policy **On Failure**.

### 3b. Set environment variables

| Variable                | Value / notes                                                                                                               |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`              | `production`                                                                                                                |
| `DATABASE_URL`          | `${{Postgres.DATABASE_URL}}`                                                                                                |
| `SESSION_SECRET`        | Generate with `openssl rand -hex 32` — keep secret                                                                          |
| `DISCORD_CLIENT_ID`     | Your Discord application's Client ID                                                                                        |
| `DISCORD_CLIENT_SECRET` | Your Discord application's Client Secret                                                                                    |
| `DISCORD_REDIRECT_URI`  | `https://<your-api-web-domain>/api/auth/callback`                                                                           |
| `DISCORD_TOKEN`         | Your Discord bot token                                                                                                      |
| `WEB_URL`               | `https://<your-api-web-domain>` (same domain — CORS origin)                                                                 |
| `BOT_INTERNAL_URL`      | `http://<bot-service-name>.railway.internal:3002` (private network)                                                         |
| `BOT_INTERNAL_SECRET`   | Any strong random string — must match the bot's value                                                                       |
| `PORT`                  | `3001` (or leave unset; Railway injects its own PORT)                                                                       |
| `REQUEST_LOG`           | Optional. `on` records every API request for the Traffic page. Off by default since v1.21.1 (the page is hidden while off). |

> **Note on sessions:** Sessions are backed by PostgreSQL via `connect-pg-simple` and are persistent across restarts — no Redis required.

### 3c. Expose the service

In **Settings → Networking**, click **Generate Domain** to get a public HTTPS URL. Use this for `DISCORD_REDIRECT_URI` and `WEB_URL`.

### 3d. Discord OAuth redirect URL

In the [Discord Developer Portal](https://discord.com/developers/applications) → **OAuth2 → Redirects**, add:

```
https://<your-api-web-domain>/api/auth/callback
```

---

## 4. Bot service

> **Note:** the main `Dockerfile` already starts the bot in the same container as
> the API (`BOT_INTERNAL_URL=http://127.0.0.1:3002`), which is how ASOP runs today:
> one service. Its start script (`scripts/start.mjs`) runs `prisma db push`
> first, then the bot and the API, and stops the container if either one stops,
> so Railway restarts both. A separate bot service from `apps/bot/Dockerfile` is
> only needed if you split them; then the bot's variables below go on that
> service instead, and `BOT_INTERNAL_SECRET` is required: without it the bot's
> internal server only listens on 127.0.0.1 (`BOT_INTERNAL_HOST` overrides).

### 4a. Create the service

Same as above but set:

- **Dockerfile path** → `apps/bot/Dockerfile`

The bot service does **not** need a public domain — it communicates with the API via Railway's private network only.

### 4b. Set environment variables

| Variable              | Value / notes                                                                                                                                                                                                                                                                     |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`            | `production`                                                                                                                                                                                                                                                                      |
| `DATABASE_URL`        | `${{Postgres.DATABASE_URL}}`                                                                                                                                                                                                                                                      |
| `DISCORD_TOKEN`       | Your Discord bot token                                                                                                                                                                                                                                                            |
| `DISCORD_CLIENT_ID`   | Your Discord application's Client ID                                                                                                                                                                                                                                              |
| `BOT_INTERNAL_PORT`   | `3002` (default, must match what API uses)                                                                                                                                                                                                                                        |
| `BOT_INTERNAL_SECRET` | Same value set in the API service                                                                                                                                                                                                                                                 |
| `WEB_URL`             | `https://<your-api-web-domain>` (dashboard links in all bot embeds — required)                                                                                                                                                                                                    |
| `API_URL`             | `http://<api-web-service-name>.railway.internal:3001` (internal image fetching — required)                                                                                                                                                                                        |
| `GITHUB_TOKEN`        | Optional. A read-only token for checking StarStrings releases; without it the bot uses GitHub's public limit, which is plenty                                                                                                                                                     |
| `UEX_KEY`             | A UEX Corp app token (uexcorp.space → My Apps) for `/price` and `/route`, sent as a Bearer token. Put it wherever the bot runs: with the main Dockerfile (bot and API in one container) that's the main ASOP service. Without it the bot calls UEX anonymously and logs a warning |

> **Why both URL vars?** `WEB_URL` is used throughout the bot to build clickable dashboard links in Discord embeds (event cards, tournament announcements, etc.). `API_URL` is used to fetch event images from the API service at runtime. Without these, links resolve to `localhost` and image embeds fail in production.

### 4c. Private networking

Railway services in the same project can reach each other at `<service-name>.railway.internal`. Set the API service's `BOT_INTERNAL_URL` to:

```
http://<bot-service-name>.railway.internal:3002
```

Replace `<bot-service-name>` with the slug shown in the bot service's Railway dashboard (e.g. `bot`, `dem-bot`).

> **Important:** Private networking uses the service's internal hostname, not the public domain. Never expose port 3002 publicly.

---

## 4.5 sc-data worker (Star Citizen game data)

Keeps our copy of the wiki's game-data extract in the shared Postgres (schemas
`scdata_raw` and `scdata`). It's a cron job: it starts, syncs if upstream has a
new build or someone pressed **Sync now**, and exits. See `apps/sc-data/README.md`.

Railway no longer reads `railway.toml` / config-as-code for new services (and
stops reading it for all services on 2026-12-01), so everything is set in the
dashboard. **The repo must not contain a root `railway.toml`**: Railway applies
it to every service from this repo and it overrides the settings below.

1. **+ New → Empty Service**, name it `sc-data`.
2. **Settings → Source**: repo `Harvey-Ryan/ASOP_Terminal`, branch `master`,
   Root Directory blank.
3. **Variables**:

| Variable                  | Value / notes                                                                                                                                |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `RAILWAY_DOCKERFILE_PATH` | `apps/sc-data/Dockerfile` (Settings → Build then shows "Set via RAILWAY_DOCKERFILE_PATH")                                                    |
| `DATABASE_URL`            | `${{Postgres.DATABASE_URL}}`                                                                                                                 |
| `GITHUB_TOKEN`            | Recommended. A token with no permissions: reading the build name and listing changed files use GitHub's API (60 requests an hour without it) |
| `SC_DATA_REPO`            | Optional. Our own public fork when the wiki is behind a patch (`scripts/scdata/README.md`); set the **same value on the main service** too   |

4. **Settings → Build → Watch Paths**: `/apps/sc-data/**`
5. **Deploy the latest commit** (Ctrl+K → Deploy Latest Commit; Restart and
   Redeploy reuse the old image). Build logs must show
   `npm ci --workspace @dem/sc-data`; deploy logs only `[sc-data] …` lines,
   ending in `Done`. The first run takes ≈ 2 minutes, ≈ 500 MB memory and adds
   ≈ 790 MB to the database (have ≈ 2 GB free).
6. **Settings → Deploy**: Cron Schedule (e.g. daily `0 9 * * *`; anything from
   every 5 minutes up works, and a run with nothing new costs one request),
   Restart Policy **Never**. "Check now" on the SC Database page asks GitHub
   straight away (it downloads nothing); new data, and a "Full re-sync", wait
   for the next scheduled run.

If a deployment of `sc-data` ever shows `[bot]`, `[gamedata]` or
`Prisma schema loaded`, it's building the main app's Dockerfile: remove the
deployment. The main Dockerfile refuses to start without `DISCORD_TOKEN` and
`SESSION_SECRET`, so it won't touch the database, but it shouldn't run there.

---

## 5. First-time deploy

1. **Trigger a deploy** on both services (push to main or click **Deploy** in the Railway UI).
2. The API service's container startup runs:
   ```
   npx prisma migrate deploy && npx tsx scripts/migrate-auctions.ts && node dist/index.js
   ```
   This applies all pending database migrations and runs a one-time data migration before the server starts.
3. Check **Logs** in both services to confirm a clean start:
   - API: `[API] Listening on http://localhost:…`
   - Bot: `[bot] Ready! Logged in as <BotName>#…`

---

## 6. Enable Privileged Gateway Intents

The bot requires two **privileged intents** that must be explicitly enabled in the Discord Developer Portal before the bot will function correctly.

1. Go to [discord.com/developers/applications](https://discord.com/developers/applications) and select your application.
2. Navigate to **Bot → Privileged Gateway Intents**.
3. Enable both:
   - **Server Members Intent** — required to track voice channel attendance and member presence.
   - **Message Content Intent** — required to read message content in certain bot interactions.
4. Click **Save Changes**.

> Without these enabled, the bot will connect to Discord but silently fail to receive the events it needs.

---

## 7. Register Discord slash commands

After the bot service is running, register all slash commands once:

```bash
# From your local machine with a filled-in .env, or via Railway's shell:
cd apps/bot
node dist/deploy.js
```

This registers the following commands:

| Command        | Purpose                                                       |
| -------------- | ------------------------------------------------------------- |
| `/event`       | Create and manage events                                      |
| `/login`       | Authenticate with the web dashboard                           |
| `/bid`         | Place a DKP auction bid                                       |
| `/wallet`      | View your DKP wallet                                          |
| `/loot`        | Interact with loot drafts                                     |
| `/fleet`       | Fleet ship lookup                                             |
| `/whohas`      | Search member inventories for an item                         |
| `/blueprint`   | Crafting recipe, dismantle return and missions that reward it |
| `/material`    | Blueprints that use a crafting material                       |
| `/item`        | Item details or commodity prices (UEX data)                   |
| `/marketplace` | Org marketplace listings                                      |
| `/help`        | Command reference                                             |

- Without `GUILD_ID` set → registers globally (takes ~1 hour to propagate to all servers).
- With `GUILD_ID=<your-guild-id>` → registers to that guild instantly (good for testing).

---

## 8. Invite the bot to your server

The website's **Add to Discord** buttons use the right link already
(`botInviteUrl()` in `packages/shared/src/setup.ts`). To make one by hand,
use the [Discord Developer Portal](https://discord.com/developers/applications)
→ **OAuth2 → URL Generator** with the scopes `bot` and `applications.commands`
and exactly these permissions (not Administrator; v1.29.0):

| Permission                 | Why it's needed                                                                                                            |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `View Channels`            | See the channels it posts in                                                                                               |
| `Send Messages`            | Post events, loot and auctions                                                                                             |
| `Send Messages in Threads` | Post in event threads                                                                                                      |
| `Create Public Threads`    | Start event and tournament posts                                                                                           |
| `Manage Threads`           | Rename, close and reopen event threads                                                                                     |
| `Embed Links`              | Show event cards                                                                                                           |
| `Attach Files`             | Post bracket and match images                                                                                              |
| `Read Message History`     | Update its own posts                                                                                                       |
| `Manage Messages`          | Pin event posts                                                                                                            |
| `Manage Channels`          | Create and remove event voice channels (and the setup checklist's "Create it", and the "events" forum when none is chosen) |
| `Manage Roles`             | The loot draft picker role, and push-to-talk in briefing channels                                                          |
| `Manage Events`            | Keep Discord events in step with ASOP                                                                                      |
| `Create Events`            | Add events to Discord's Events list                                                                                        |
| `View Audit Log`           | Find who added the bot, to send them the setup link                                                                        |

Servers that added the bot with Administrator keep it until they re-invite.

-----------|----------------|
| `View Channel` | Read channels and categories |
| `Send Messages` | Post event and tournament announcements |
| `Send Messages in Threads` | Post inside forum threads |
| `Embed Links` | Render rich embeds in messages |
| `Read Message History` | Fetch starter messages in forum threads |
| `Manage Channels` | Create and archive voice channels for events |
| `Manage Threads` | Archive threads and manage forum posts |
| `Manage Events` | Create Discord Scheduled Events |

---

## 9. Uploads (user-uploaded images)

The current setup stores uploaded images in `apps/api/uploads/` inside the container. **These are ephemeral** — they will be lost on redeploy. For production persistence either:

- Mount a Railway persistent volume at `/app/apps/api/uploads`, or
- Migrate image storage to an S3-compatible bucket (Cloudflare R2, AWS S3).

Since v1.40.0 every upload is shrunk to fit 2560 px and saved as WebP (camera
data dropped, SVGs turned into pictures), each server has a limit
(`UPLOADS_SERVER_CAP_MB`, default 200), and Admin → Overview → Image storage
shows the disk and each server's usage.

---

## 10. Tournament module

The Tournaments module is enabled per-guild from the web dashboard. Once enabled, configure it under **Settings → Tournaments**:

- **Announcement channel** — A forum channel where tournament bracket threads are automatically created and updated.
- **H2H announcement channel** — A text channel where head-to-head match results are announced.
- **Hide ELO ratings** — Hides the Rankings tab and ELO change summaries from members. Ratings are still calculated internally.

No additional environment variables are required for the tournament module.

---

## Optional integrations

These environment variables enable optional features. The app starts and runs normally without them.

### API + Web service

The ship list for fleets (v1.32.0) is fetched from RSI's public Ship Matrix
(`robertsspaceindustries.com/ship-matrix/index`) at start-up and daily; no key
is needed. `FLEETYARDS_CLIENT_ID` / `FLEETYARDS_CLIENT_SECRET` are no longer
used and can be removed.

| Variable                     | Feature                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UEX_KEY`                    | UEX Corp API key for weekly commodity price sync                                                                                                                                                                                                                                                                                                                                             |
| `PUBLIC_SITE_URL`            | Additional CORS origin (if the dashboard is served from a different domain)                                                                                                                                                                                                                                                                                                                  |
| `UPLOADS_DIR`                | Override the default uploads directory path                                                                                                                                                                                                                                                                                                                                                  |
| `UPLOADS_SERVER_CAP_MB`      | Optional. Each server's image space in MB (default 200). Uploads past it are refused with a clear message.                                                                                                                                                                                                                                                                                   |
| `ROLECALL_API_URL`           | RoleCall integration API base URL                                                                                                                                                                                                                                                                                                                                                            |
| `ROLECALL_API_KEY`           | RoleCall integration API key                                                                                                                                                                                                                                                                                                                                                                 |
| `ACTIVITY_SERVER_IDS`        | Optional. Comma-separated Discord server ids that get Activity (RoleCall). Defaults to Fleet 919; every other server doesn't see the module.                                                                                                                                                                                                                                                 |
| `AI_KEY_SECRET`              | Needed for the AI assistant (v1.56.0). A random secret of 32+ characters (for example `openssl rand -base64 48`) that encrypts servers' AI keys. Set it on the main ASOP service (API and bot share it). Keep it only in Railway, never in the database or repo; changing or losing it makes every saved key unreadable (admins then add their keys again). Without it, keys can't be saved. |
| `PARTNER_API_ENABLED`        | Optional. `on` switches on the Partner API (v1.80.0, `/api/v1/partner`, docs/features/partners/partner-api.md): other orgs' tools with keys from a server's admins, the change feed and webhook deliveries. Off (unset), the API and the Partners admin routes answer 404. Webhook secrets are encrypted with `AI_KEY_SECRET`, so a webhook needs that set too.                              |
| `CLAUDE_CONNECTOR_ENABLED` | Optional. `on` switches on the Claude connector (v1.83.0, docs/features/connector/claude-connector.md): event creators connect Claude at `<WEB_URL>/api/mcp` to draft mission briefings. Off (unset), its addresses answer 404 and saved connections stop working. Needs `WEB_URL` to be the website's public https address. |
| `CLAUDE_CONNECTOR_SERVER_IDS` | Optional. Comma-separated Discord server ids the Claude connector works in. Defaults to Fleet 919. |
| `AI_SERVER_IDS`              | Optional. Comma-separated Discord server ids offered the AI assistant, or `*` for every server. Defaults to Fleet 919.                                                                                                                                                                                                                                                                       |
| `PLATFORM_ADMIN_DISCORD_IDS` | Comma-separated Discord user ids of the platform admins (the admin panel at `/dashboard/admin`, roadmap board, game-data re-sync, data reviewers). No default since v1.59.2: unset means nobody can open the admin panel, and the API logs a warning at start-up.                                                                                                                            |

---

## Environment variable summary

### API + Web service

```
NODE_ENV=production
DATABASE_URL=${{Postgres.DATABASE_URL}}
SESSION_SECRET=<random-32-bytes-hex>
DISCORD_CLIENT_ID=<app-client-id>
DISCORD_CLIENT_SECRET=<app-client-secret>
DISCORD_REDIRECT_URI=https://<domain>/api/auth/callback
DISCORD_TOKEN=<bot-token>
WEB_URL=https://<domain>
BOT_INTERNAL_URL=http://<bot-service>.railway.internal:3002
BOT_INTERNAL_SECRET=<shared-secret>
```

### Bot service

```
NODE_ENV=production
DATABASE_URL=${{Postgres.DATABASE_URL}}
DISCORD_TOKEN=<bot-token>
DISCORD_CLIENT_ID=<app-client-id>
BOT_INTERNAL_PORT=3002
BOT_INTERNAL_SECRET=<shared-secret>
WEB_URL=https://<domain>
API_URL=http://<api-web-service>.railway.internal:3001
```
