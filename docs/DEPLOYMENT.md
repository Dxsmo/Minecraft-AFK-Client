# Deployment Guide — Raspberry Pi 5 + Cloudflare

This guide covers taking the service from "runs on my laptop" to a
production deployment on a Raspberry Pi 5 (8 GB), reachable over HTTPS on
your own domain via Cloudflare.

## 1. Raspberry Pi OS setup

1. Flash **Raspberry Pi OS Lite (64-bit)** to an SD card / SSD (SSD boot
   strongly recommended for reliability + Minecraft/DB I/O).
2. Enable SSH, set a strong password, and update the system:
   ```bash
   sudo apt update && sudo apt full-upgrade -y
   sudo reboot
   ```
3. Create a dedicated, unprivileged user for the service (skip if using
   Docker only, still recommended for the systemd fallback):
   ```bash
   sudo adduser --system --group --home /opt/afk-service afkservice
   ```

## 2. Installing Docker (recommended path)

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"
# log out/in for the group change to apply
docker compose version
```

## 3. Getting the code onto the Pi

Prefer Git so generated development files are never transferred:

```bash
git clone <your-fork-or-repo-url> /opt/afk-service
cd /opt/afk-service
cp .env.example .env
nano .env   # fill in real SESSION_SECRET, INITIAL_ADMIN_PASSWORD, SITE_ADDRESS, PUBLIC_ORIGIN
```

Do **not** copy the complete development directory with Finder or `scp -r`.
Local `node_modules`, `dist`, `backend/rust-bot/target`, databases and IDE files
can be several gigabytes and are not needed by Docker. If Git cannot be used,
sync only non-ignored source files from the repository root:

```bash
rsync -az --delete --filter=':- .gitignore' --exclude='.git/' ./ \
  <pi-user>@<pi-host>:/opt/afk-service/
```

Files excluded by `.gitignore` (including the Pi's `.env` and database data)
are protected from this rsync deletion.

Generate a strong session secret:

```bash
openssl rand -hex 32
```

Set the browser-facing origin explicitly. For example, for
`https://afk.example.com`, use:

```dotenv
PUBLIC_ORIGIN=https://afk.example.com
CORS_ORIGINS=https://afk.example.com
SESSION_COOKIE_SECURE=true
TRUSTED_PROXIES=loopback,uniquelocal
```

Website sockets reject missing/untrusted Origins; browser write requests use
the same allowlist. Include only actual trusted origins, without wildcards.
`TRUSTED_PROXIES` applies to the backend's immediate proxies; narrow it to the
actual internal proxy addresses where practical. Separately configure Caddy's
trusted proxies for your Cloudflare/tunnel setup and verify that login limits
see visitor IPs rather than one shared proxy IP. See [SECURITY.md](SECURITY.md).
`frontend/Caddyfile` trusts private ranges (the `cloudflared` container) and the
Cloudflare edge ranges and forwards `Cf-Connecting-Ip` as `X-Forwarded-For`;
update the ranges there if Cloudflare publishes new ones.

## 4. Running with Docker Compose

```bash
docker compose build
docker compose up -d
docker compose logs -f backend
```

Verify:

```bash
curl -s http://localhost/api/health
# {"status":"ok"}
```

The stack is configured with `restart: unless-stopped`, so all three
containers automatically start again after a Raspberry Pi reboot (as long
as the Docker daemon itself is enabled, which `get.docker.com` does by
default: `sudo systemctl enable docker`).

## 5. Reverse proxy & HTTPS options

You have three supported options, pick one:

### Option A — Cloudflare Tunnel (recommended for a home Raspberry Pi)

No router port forwarding and no public/static IP required (works behind
CGNAT / DS-Lite). Cloudflare reaches the Pi through an outbound-only
connection and terminates HTTPS for you.

1. In the Cloudflare dashboard: **Zero Trust → Networks → Tunnels →
   Create a tunnel** (type: *Cloudflared*). Name it e.g. `afk` and copy
   the **connector token** it shows.
2. Add a **Public Hostname** to the tunnel:
   - Subdomain: leave empty for the root, or e.g. `afk`
   - Domain: `desmo.club`
   - Service: **`HTTP`** → URL **`web:80`**
3. On the Pi, put the token into `.env`:
   ```bash
   TUNNEL_TOKEN=eyJ...your-token...
   SITE_ADDRESS=:80
   ```
4. Start the stack with the tunnel profile:
   ```bash
   docker compose --profile tunnel up -d
   docker compose logs -f cloudflared   # should show "Registered tunnel connection"
   ```
   The `cloudflared` container has `restart: unless-stopped`, so it also
   comes back automatically after a reboot.

### Option B — Cloudflare proxies + terminates TLS ("Flexible"/"Full")

1. In Cloudflare DNS, add an `A` record for your subdomain (e.g. `afk`)
   pointing at your home/router's public IP, with the orange cloud
   (proxied) enabled.
2. Forward ports `80` (and `443` if using Full mode) from your router to
   the Raspberry Pi's local IP.
3. Set `SITE_ADDRESS=:80` in `.env` so Caddy just serves plain HTTP
   locally; Cloudflare handles HTTPS for visitors.
4. **Full (strict)** mode (recommended over Flexible): generate a
   Cloudflare **Origin Certificate** (Cloudflare dashboard → SSL/TLS →
   Origin Server), and configure Caddy to use it instead of `:80` — see
   the commented example in `frontend/Caddyfile`. This keeps the
   Cloudflare↔Pi hop encrypted too (Flexible mode does not).

### Option C — Caddy provisions its own Let's Encrypt certificate

1. Set Cloudflare DNS to **DNS only** (grey cloud) for the subdomain, or
   use Cloudflare's "Full (strict)" + origin cert as above if you still
   want Cloudflare's proxy/CDN features.
2. Forward ports `80` and `443` to the Pi.
3. Set `SITE_ADDRESS=afk.example.com` in `.env` (your real domain). Caddy
   automatically requests and renews a Let's Encrypt certificate.

> **Important:** Cloudflare alone is not a complete security solution.
> The Raspberry Pi itself must still be hardened (firewall, SSH keys,
> automatic updates) — see below.

## 6. Firewall

Use `ufw` to only expose what's needed:

```bash
sudo apt install -y ufw
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
sudo ufw status verbose
```

Do **not** expose port `4000` (the backend) directly — it should only be
reachable from the `web`/Caddy container over the internal Docker network,
which is already the case with the provided `docker-compose.yml` (no
`ports:` mapping for `backend`, only `expose` via the internal network).

Additional hardening:

- Disable SSH password auth, use key-based auth only
  (`PasswordAuthentication no` in `/etc/ssh/sshd_config`).
- `sudo apt install unattended-upgrades` for automatic security patches.
- Keep Docker images updated (see "Updates" below).

## 7. Auto-start after reboot

Docker Compose containers with `restart: unless-stopped` come back up
automatically once the Docker daemon starts, and the daemon itself starts
on boot via systemd (`docker.service` is enabled by the official install
script). No extra steps needed. Verify with:

```bash
sudo systemctl is-enabled docker
sudo reboot
# after it comes back up:
docker compose ps
```

## 8. Non-Docker fallback (systemd)

Without Docker, install Node.js 24+, Python 3, make, a C++ compiler and CMake
for native dependencies. No Java or Rust runtime is required.

```bash
cd /opt/afk-service/backend
npm ci
npm run build
npm prune --omit=dev
npx prisma migrate deploy
sudo cp ../scripts/systemd/afk-backend.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now afk-backend
sudo systemctl status afk-backend
```

For the frontend + reverse proxy, install Caddy as a system package
(`https://caddyserver.com/docs/install`) and point it at
`frontend/Caddyfile` after running `npm run build` in `frontend/` and
adjusting the `root` path to the built `frontend/dist` directory (instead
of `/srv`, since there's no Docker volume here). Enable it with
`sudo systemctl enable --now caddy`.

## 9. Backups

The backend makes a complete backup every night at 04:30 (database, Microsoft
sign-ins, `.env`) without stopping any account and keeps the latest 7. The page
"Raspberry Pi" lists them, starts one by hand and offers them for download to
admins with two-factor authentication. Put them on another drive than the data:

```dotenv
BACKUP_DIR=/mnt/nvme/afk-backups
```

Restore one of them (the previous database is kept as `afk.db.before-restore`):

```bash
bash scripts/restore-backup.sh backups/afk-backup-YYYYMMDD-HHMMSS.tar.gz
```

An admin who lost both phone and recovery codes gets back in with
`bash scripts/reset-2fa.sh <username>`.


Use a complete backup before updates:

```bash
cd /opt/afk-service
bash scripts/backup-stack.sh
```

This stops/resumes the backend for a consistent snapshot and archives its SQLite
database, website data and per-account Microsoft caches with private permissions.
Keep `.env` separately. See [the migration guide](ENGINE-MIGRATION.md).

## 10. Updates

```bash
cd /opt/afk-service
git pull --ff-only origin master
bash scripts/backup-stack.sh
bash scripts/update.sh
docker compose logs --tail=100 backend
```

All images build before any running container is replaced. SQLite migrations
run at backend startup. Existing volumes and account IDs remain in place. The
old `update-bedrock.sh` filename forwards to the complete update. Both engines
ship in the backend image. Native dependencies are compiled in the Docker build;
subsequent updates reuse the dependency layers. No Rust or Java build is needed.

For routine updates, run `git pull --ff-only origin master` and
`bash scripts/update.sh` in the existing project directory. The script keeps
the current containers running while all images build, then replaces changed
containers and waits for readiness. Account connections are interrupted when
their services restart; a backend restart also requires website users to log in
again. The complete backup shown above briefly stops account services separately
for its consistent snapshot; it is not part of the image build.

The update script defaults to one concurrent image build to reduce peak RAM
pressure on the Pi. Larger hosts can override this using
`COMPOSE_PARALLEL_LIMIT=2 bash scripts/update.sh`
([Compose concurrency setting](https://docs.docker.com/compose/how-tos/environment-variables/envvars/#compose_parallel_limit)).
Backend production dependencies have their own cache stage, so source-only
changes no longer rerun `npm prune`. Frontend builds copy only their actual
inputs, so changing its README or Caddyfile does not recompile the frontend.
These follow Docker's [cache guidance](https://docs.docker.com/build/cache/optimize/).
The first build after this Dockerfile change may need to populate new cache
layers; download speed, SD/SSD performance and available RAM determine the time.
No fixed update duration is guaranteed.

Do not use `--no-cache`, `docker builder prune`, `docker system prune -a`, or
`docker compose down -v` as routine update steps: they discard reusable caches
or, with `down -v`, the persistent data volumes. Keep the existing Compose project
name and data volumes. There is no need to stop the stack before building.

## 11. Troubleshooting

| Symptom | Check |
|---|---|
| Account remains CONNECTING | Inspect its console for authentication, unsupported protocol or world-entry timeout. |
| An old account requests a device code | The previous cache is missing, incompatible or expired; settings/history remain. Complete the new Microsoft sign-in. |
| Bedrock version rejected | Choose a codec listed by the installed engine and verify the host/UDP port. |
| Java version rejected | Mineflayer supports up to 26.1 and same-protocol release aliases. Newer protocols need an engine upgrade or server-side protocol compatibility. |
| Held inputs do nothing | Verify the selected Off/Left/Right setting, reachable target, held item and server cooldowns. |
| Login cookie absent over local HTTP | Use `SESSION_COOKIE_SECURE=false` only for local HTTP development. |
| CSRF rejected | Echo the current `afk_csrf` cookie in `x-csrf-token` for writes. |
| High memory usage or shared outage | Collect `bash scripts/diagnose-disconnects.sh 2h` and measure per-account processes on the actual host. |
