# Minecraft AFK Client Management Service

A self-hosted, production-oriented web service to manage multiple Minecraft
bot accounts: start/stop/restart them independently, watch a live
per-account console, run commands, configure account automation, and
control access with a proper user/role system. Built to run comfortably on
a Raspberry Pi 5 (8 GB) and be exposed to the internet behind Cloudflare.

---

## 1. Tech stack & architecture

```
Frontend (React + TS + Vite + Tailwind)
        │  HTTP + WebSocket (cookies, CSRF header)
        ▼
API / WebSocket layer (Fastify)
        │
        ▼
Application services (auth, users, accounts, commands, logging)
        │
        ▼
Minecraft Client Manager (ClientManager)
        │
        ▼
MinecraftClient supervisors (reconnects + watchdogs + startup admission)
        │  per-account NDJSON / isolated Node processes
        ├── Java: Mineflayer 4.39.0
        └── Bedrock: bedrock-protocol 3.60.1
                         │
                         ▼
                 Minecraft Server(s)
```

| Layer     | Choice                                                        |
|-----------|----------------------------------------------------------------|
| Backend   | Node.js 24+, TypeScript, Fastify, `@fastify/websocket`         |
| Minecraft | [Mineflayer](https://github.com/PrismarineJS/mineflayer) (Java) + [bedrock-protocol](https://github.com/PrismarineJS/bedrock-protocol) (Bedrock) |
| Database  | SQLite via Prisma ORM                                          |
| Auth      | Argon2id password hashing, **server-side sessions** (cookie + DB), CSRF double-submit cookie |
| Logging   | Pino (structured JSON), secrets redacted                       |
| Frontend  | React + TypeScript + Vite + Tailwind CSS + React Router         |
| Reverse proxy | Caddy (automatic HTTPS, low resource use)                  |
| Deployment | Docker Compose (primary) or systemd (fallback)                |

**Why sessions instead of JWT?** Sessions are stored server-side (SQLite),
so disabling a user or forcing logout takes effect immediately — no token
blocklist needed. This is simpler to reason about and audit on a
single-node Raspberry Pi deployment.

Backend module layout (`backend/src`):

```
api/            system status, audit log endpoints
auth/           password hashing, sessions, RBAC middleware, login routes
users/          user CRUD (admin-only)
accounts/       Minecraft account CRUD, ownership checks, assignments
notes/          rich-text notes, owner-managed read/write sharing
minecraft/      MinecraftClient (state machine + subprocess control), ClientManager
mineflayer-bot/ Java authentication, world interactions and inventory gateway
bedrock-bot/    Bedrock authentication, RakNet, inventory and held inputs
commands/       permission-checked command dispatch
websocket/      live console + dashboard WebSocket routes
logging/        pino logger, console log persistence, audit log
database/       Prisma client singleton
config/         typed environment configuration
```

---

## 2. Prerequisites

- Node.js 24+ and npm
- Docker + Docker Compose (recommended)
- A server compatible with the installed Java/Bedrock codecs
- For native dependencies outside Docker: Python 3, make, a C++ compiler and CMake

Existing installation: see [engine migration and account retention](docs/ENGINE-MIGRATION.md).

---

## 3. Local development

### 3.1 Backend

```bash
cd backend
cp ../.env.example .env        # then edit values, see section 4
npm install
npx prisma migrate dev         # creates backend/data/afk.db + applies schema
npm run dev                    # http://localhost:4000
```


On first start, if no ADMIN user exists yet, one is created automatically
from `INITIAL_ADMIN_USERNAME` / `INITIAL_ADMIN_PASSWORD` in `.env` (defaults
to `Desmo` / whatever you set — **change the default password**). After
that, credentials only live in the database as an Argon2 hash.

### 3.2 Frontend

```bash
cd frontend
npm install
npm run dev                    # http://localhost:5173
```

The Vite dev server proxies `/api` and `/ws` to `http://localhost:4000`
(see `frontend/vite.config.ts`), so both servers must be running.

### 3.3 Tests

```bash
cd backend
npm test
```

Runs against an isolated `backend/data/test.db` (never your dev/prod
database). Covers: password hashing, session lifecycle, RBAC/ownership
checks for Minecraft accounts, command-execution permission checks, user
service invariants (last-admin protection, session invalidation), and the
`MinecraftClient` state machine (`OFFLINE → CONNECTING → ONLINE`,
reconnect scheduling, manual disconnect, command dispatch, NDJSON event
handling) using mocked processes. Additional integration tests run isolated local Java
protocol servers; no Microsoft or production account is used.

With Vite running, the uploader-category browser regression check can be run
from the repository root using an installed Playwright and Chrome:

```bash
PLAYWRIGHT_MODULE=/path/to/node_modules/playwright UI_URL=http://127.0.0.1:5173 node scripts/ui/uploader-categories-check.mjs
```

It mocks all APIs and sockets and checks admin isolation, uploader grouping,
profiles shared between separate browser contexts, legacy import, failed-write
retries, 500 ms animations and layouts from 320 to 1280 pixels wide.
Set `CHROME_EXECUTABLE` to use a different Chromium executable.

---

## 4. Environment variables

Copy `.env.example` to `.env` (repo root) for Docker Compose, or to
`backend/.env` for local `npm run dev`. **Never commit `.env`.**

| Variable | Purpose |
|---|---|
| `NODE_ENV` | `development` / `production` / `test` |
| `HOST`, `PORT` | Backend bind address (default `0.0.0.0:4000`) |
| `PUBLIC_ORIGIN` | Origin the frontend is served from |
| `DATABASE_URL` | SQLite file path, e.g. `file:./data/afk.db` |
| `SESSION_SECRET` | Long random string (`openssl rand -hex 32`) |
| `SESSION_COOKIE_NAME`, `SESSION_TTL_HOURS`, `SESSION_COOKIE_SECURE` | Session cookie tuning; keep `SESSION_COOKIE_SECURE=true` in production (HTTPS) |
| `INITIAL_ADMIN_USERNAME`, `INITIAL_ADMIN_PASSWORD` | Only used to bootstrap the very first admin |
| `LOGIN_RATE_LIMIT_MAX`, `LOGIN_RATE_LIMIT_WINDOW` | Brute-force protection on `/api/auth/login` |
| `LOG_LEVEL` | Pino log level |
| `CORS_ORIGINS` | Allowed origins (only relevant when frontend/API are on different origins, e.g. local dev) |
| `SITE_ADDRESS` | Domain for the Caddy container (see `docker-compose.yml` / section 6) |

---

## 5. Admin & user management

- The **first** admin is bootstrapped from `.env` on first boot (see above).
- Admins manage further users under **Admin Panel** in the sidebar: create,
  change role, disable/enable, delete, and reset passwords.
- **Restart all** in the Admin Panel restarts the Minecraft accounts that are
  online at the moment of the click, each once with a five-second offline pause.
  Offline/connecting/reconnecting accounts are left alone. The action requires
  an admin session and CSRF token and is recorded in the audit log.
- Admins can assign, change or clear an optional **Minecraft-Name** for each
  website user. The account list shows that creator's small skin head directly
  left of the eye button, including for shared accounts. Heads are fetched from
  [MCHeads](https://mc-heads.net/) through the authenticated backend, with a
  bounded cache and a placeholder if no name is assigned or the service is
  unavailable. Browser requests stay on this website's origin.
- All users can blur/reveal their visible accounts using the eye button.
  Blur status and account order are saved in each website user's database profile
  and restored on every device. Personal sorting never changes another user's
  arrangement, including for shared accounts. Profiles are loaded before cards
  appear, so saved blur settings do not flash unblurred during loading.
- Admin dashboards group accounts by their uploader, with a collapsible category
  for every website user, including users without uploads. Accounts whose uploader
  was deleted appear under **Ohne Uploader**. Category arrows change the category
  order; account arrows move accounts within their uploader's category. Opening
  and closing animates over 500 ms. Category order and open/closed states are saved
  separately in each admin's database profile and restored on every device.
  Normal users keep their flat list of assigned accounts.
- Existing browser blur/category settings are imported once on first use if the
  user has no saved server profile yet. An existing server profile always wins;
  old local keys are only removed after the server confirms the profile. Edits
  save automatically, remain queued on temporary failures with a retry action, and finish
  when navigating between pages. Returning focus refreshes the saved profile.
- Every user picks the website colour for their own view under **Settings →
  Color**: a preset or any custom colour. It is saved on click in the same
  database profile and is already part of the login response, so the website
  opens in it on every device. The login screen keeps its own look, and status
  colours (online, warning, error) never change.
- The system will always refuse to delete/disable/demote the **last**
  remaining active admin, so you can't lock yourself out.
- Any user can change their own password under **Settings** (requires the
  current password; invalidates all existing sessions on success).
- Roles: `ADMIN` (sees/manages all Minecraft accounts) and `USER` (only sees Minecraft
  accounts explicitly assigned to them, enforced **server-side** on every
  API route — not just hidden in the UI).

Every active user can create notes under **Notizen**. Notes start private,
including against other admins. The creator uses **Zugriff** to grant individual
users **Nur lesen** or **Lesen & schreiben** by entering their exact username;
only existing recipients are listed. Unknown usernames receive feedback rather
than suggestions. Only the creator can change access
or delete the note. Text supports headings, bold, underline, lists and left or
centered alignment in a dark A4-style editor that grows with the document.
Changes save automatically. Concurrent edits preserve the unsaved draft instead
of overwriting a newer version, with options to reload or save a private copy.
There is no word/character cap; each save request has a 64 MiB transport limit.

Website login and sharing match usernames regardless of letter case; passwords
remain case-sensitive. The browser's password manager can save and fill in the
login; the website never persists the password in localStorage. Press **Enter** in the
login form to sign in.

---

## 6. Minecraft account configuration

Java uses **Mineflayer 4.39.0**; Bedrock uses **bedrock-protocol 3.60.1**.
The website framework, roles, account IDs and existing data remain in place.
See [engine migration](docs/ENGINE-MIGRATION.md) for installation and login caches.

- Microsoft device-code login persists a separate cache for each account.
  Incompatible or expired caches require one new sign-in.
- The version selector reads installed codecs. Java supports up to **26.1**
  (with same-protocol release aliases); Bedrock defaults to **1.26.51**.
  Java automatic detection queries server status; Bedrock uses its UDP advertisement.
- Java and Bedrock accounts are added and authenticated separately. Adding one
  edition never discovers, links or creates an account for the other edition.
- Crouch remains held. Silent checks after home/TPA/position transitions run
  after 3 seconds; periodic and restart checks remain. Checks never toggle off.
- Auto button Off/Left/Right repeats game interactions without a video
  session and restores it after respawns/reconnects. Game/server cooldowns apply.
  Clicks use the looked-at block face; only living mobs are attacked (never
  items, XP orbs, arrows, holograms or players, which servers kick for).
- AutoSell shifts player inventory items into its current sale menu and waits
  for acknowledgments. Bedrock sends independent stacks together into separate
  empty destinations, avoiding a round trip per stack. Completed Java batches
  with unchanged counts close by the next sale deadline; only server payout
  messages count as earnings. Timeouts recover with finite deadlines. World changes
  discard stale tasks. Announced restarts pause selling from 10 seconds before
  until **2 minutes after** the restart, including controller reconnects.
- Quick buttons beside the console (desktop): every connection sends `/homes`
  5 seconds after joining (without closing an open spawner menu), up to three
  more times while the server does not answer, and again 1.5 seconds after a
  `/sethome` or `/delhome` from the console. Other server lines in between do
  not cut the list. The answered homes become buttons that run `/home <name>`.
  The TPA and PAY lists store player names per account; TPA rows run `/tpa` or
  `/tpahere`, PAY pays the whole balance to that player once, "−" removes a row.
- Auto Pay splits the whole balance between up to 8 players by percent every day
  at each chosen time (German time, 00:00 by default, up to 12 per account). An
  account that is reconnecting at that time pays once it is back, within 15
  minutes; a stopped account skips it. AutoSell closes its menu and waits until
  the payment is through. Commands the server refuses while it saves the
  inventory are repeated. Shares are paid one after the other with a `/bal`
  check in between and are never sent twice unchecked.
- Deaths: the bot reports its own death (health 0) and the server's line next to
  it becomes the reason. Everyone with access sees a notification at the top
  right on every page until they click it; it opens the account. Kept 30 days.
  Bedrock accounts ask for a respawn after 2 seconds, as Java accounts do.
- Manual commands take priority. `/desmo` (also `/sm` or `/SM`) reads nine `/sellmulti` categories
  (menu title is not required; small-caps tooltips are understood).
- Spawner, page 1 only: drop items are clicked into the inventory and dropped
  from there ("Ganze Seite droppen" when every stack is a drop item); "Alles
  verkaufen" is pressed at 30+ sell-item stacks or when only sell items are
  left. Mode "Nur bei Aktivierung" runs one cycle per Clean-spawner click
  (max. 2 minutes); "Durchgehend aktiv" keeps the menu open 24/7, reopens it
  after closes/teleports and pauses /sell. Held sneak is kept; it is lifted
  for a single click only if a sneaking click does not open the spawner.
  Both editions request four chunks view distance;
  simulation distance remains controlled by the server.
- Clicking an account icon opens the searchable, alphabetically sorted chooser
  containing **1,489 transparent PNGs**, with custom upload still available.
- Ordinary disconnects retry after 15 seconds. Server login throttles wait
  60–300 seconds; repeated unavailable-service failures back off to 120 seconds.
  Manual restarts wait five seconds. Automatic game commands are limited to
  `/sell`; reconnects never return home or replay manual commands.
  Completed behavior passes feed the existing frozen-client watchdog.

### Feature visibility

Live inventory viewing, moving and dropping remain removed for all roles,
including their API routes. Balance polling, auto-home and auto-TPA remain removed. Manually entered commands
remain available through the console. Microsoft credentials never appear in
account API responses.

---

## 7. Live console & commands

Each account has a live, terminal-styled console (`/accounts/:id`) backed
by a WebSocket (`/ws/accounts/:id`), showing:

- `SYSTEM` events (connect/reconnect/disconnect)
- `CHAT` (other players' chat)
- `SERVER_MESSAGE` (non-chat server messages)
- `USER_COMMAND` (what you sent)
- `WARNING` / `ERROR`

Only slash commands beginning with `/` can be sent from the console, through
its WebSocket or via `POST /api/minecraft/accounts/:id/command`. Plain chat,
empty commands and embedded control characters are rejected before reaching
the bot. Valid commands are forwarded as-is to the
Minecraft server through the bot. **The service never bypasses server
permissions** — if the bot account isn't OP'd or lacks a permission-plugin
grant, the vanilla server will reject the command exactly as it would for
a real player. The last 20,000 console lines per account are persisted to
SQLite and pruned automatically. The console loads recent history and keeps
new lines visible without losing the user's position when reading older output.

Health, hunger and reconnect-attempt counters are no longer collected or sent
as website status telemetry by either bot edition or the supervisor.

Below 1024px the website uses full-width content and a bottom navigation for
Accounts, Admin Panel and Raspberry Pi (admins) and Settings. Account status, lifecycle controls,
console commands and core settings remain available. Sale graphs, account images,
creator avatars, sorting and spawner/access tuning are
omitted from this compact view; graphs/images/avatars are not loaded there.
Dense tables become vertical cards, log messages wrap, account dialogs scroll
inside the viewport, and the console reserves space for the bottom navigation.
Restart leaves the account offline for five seconds before reconnecting.

---

## 8. Security summary

- Argon2id password hashing (tuned for constrained hardware)
- Server-side sessions, `HttpOnly` + `SameSite=Lax` cookies,
  `Secure` in production. Cookies are browser-*session* cookies (no
  `Expires`/`Max-Age`), so closing the browser logs the user out, and
  every backend restart wipes all sessions server-side too — a fresh
  login is always required after either.
- Persistent data (users, Minecraft accounts, assignments, console/audit
  logs) survives restarts via the SQLite file in the `backend_data`
  Docker volume; only *sessions* are intentionally cleared on restart.
- CSRF protection via double-submit cookie (`afk_csrf` cookie +
  `x-csrf-token` header on authenticated website writes)
- Explicit trusted Origins for website writes/sockets; live connections
  recheck current sessions and account/admin rights before queued actions
- Full RBAC + per-account ownership checks enforced in every API route
  (not just hidden in the UI)
- Rate limiting: global (400 req/min) + strict login limiter
  (twice the legacy `LOGIN_RATE_LIMIT_MAX` per `LOGIN_RATE_LIMIT_WINDOW`, default 10/min)
- Security headers via `@fastify/helmet` and Caddy (including frontend CSP)
- Zod input validation on every request body
- Audit log for admin-critical actions (user/account CRUD, assignments,
  start/stop/restart, commands executed, logins)
- Secret-bearing structured log fields and audit details are redacted;
  public user/account response selectors exclude passwords and tokens
- Minecraft credentials (`credentialsSecret`) never leave the backend

See [the security overview](docs/SECURITY.md) and
[the V4.2.0 review](docs/SECURITY_REVIEW.md) for verification and deployment limits.

---

## 9. Docker deployment (recommended)

```bash
cp .env.example .env      # edit SESSION_SECRET, INITIAL_ADMIN_PASSWORD, SITE_ADDRESS, ...
docker compose build
docker compose up -d
docker compose logs -f
```

This starts two containers:

- **backend**: Fastify, SQLite, WebSockets and isolated Node processes for each
  Minecraft account. Website data and authentication caches stay in `backend_data`.
- **web**: Caddy serves the React SPA and proxies `/api/*` and `/ws/*` to the backend.

For an existing installation, back up the data and use `bash scripts/update.sh`;
see [the migration procedure](docs/ENGINE-MIGRATION.md).

Set `SITE_ADDRESS` in `.env` to your real domain (e.g. `afk.example.com`)
for Caddy to automatically provision HTTPS via Let's Encrypt, or leave it
as `:80` if Cloudflare (or another proxy) terminates TLS instead. See
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) for the full Raspberry Pi +
Cloudflare walkthrough (DNS, HTTPS modes, firewall, backups, updates,
troubleshooting).

---

## 10. Documentation index

- [`docs/RESOURCE-MEASUREMENTS.md`](docs/RESOURCE-MEASUREMENTS.md) — measured local
  backend CPU/RAM, an isolated repeatable benchmark, and a read-only Linux sampler
  for separate Java/Bedrock process measurements on the actual bot host.
- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — Raspberry Pi 5 setup, Docker
  vs systemd, Caddy reverse proxy, Cloudflare DNS/HTTPS, firewall,
  backups, updates, troubleshooting.
- [`docs/SECURITY_REVIEW.md`](docs/SECURITY_REVIEW.md) — V4.2.0 security findings,
  fixes, test evidence and unverified deployment boundaries.
- [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md) — current protocol, authentication,
  renderer and verification boundaries.
- [`docs/ENGINE-MIGRATION.md`](docs/ENGINE-MIGRATION.md) — updating, account
  retention, authentication caches and local verification.
- `.env.example` — all environment variables with descriptions.
- `scripts/backup-db.sh` / `scripts/restore-db.sh` — SQLite backup/restore
  (works for both Docker and bare-metal installs).
- `scripts/systemd/afk-backend.service` — systemd unit for the non-Docker
  fallback deployment.

---

## 11. Known limitations / future work

- Microsoft can require another sign-in if previous refresh tokens are no longer
  accepted. Each edition signs in independently.
- Measure the new per-account Node processes on the actual host before choosing
  capacity. Historical Azalea/shared-JVM measurements do not predict this engine.
- Live camera and manual movement/inventory APIs remain removed.
- No built-in email/2FA — access control relies on strong passwords +
  the RBAC/audit system described above. Consider adding 2FA if exposing
  this beyond a small trusted group.
- System monitoring is intentionally minimal (`os.loadavg`/`os.freemem`)
  to keep overhead low on the Pi; no external metrics/agent is bundled.
