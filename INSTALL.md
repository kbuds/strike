# Installing Strike

This guide takes you from a fresh server to Strike running at your own HTTPS address. Allow about 15 minutes.

**Contents**
1. [Requirements](#1-requirements)
2. [Copy the files to your server](#2-copy-the-files-to-your-server)
3. [Configure](#3-configure)
4. [Start Strike](#4-start-strike)
5. [Put it on HTTPS](#5-put-it-on-https) (Cloudflare Tunnel, Caddy or Nginx)
6. [First sign-in](#6-first-sign-in)
7. [Install on phones](#7-install-on-phones)
8. [Updating](#8-updating)
9. [Backup and restore](#9-backup-and-restore)
10. [Troubleshooting](#10-troubleshooting)

---

## 1. Requirements

- **A server or always-on computer** running Linux, macOS or Windows with WSL2. x86_64 and ARM64 both work: a cheap VPS, a home server, an Oracle Cloud free-tier instance or a Raspberry Pi 4/5. Strike needs about 150 MB of RAM.
- **Docker** with the **Compose plugin**. Check with:
  ```bash
  docker --version
  docker compose version
  ```
  If either is missing, follow the official guide at https://docs.docker.com/engine/install/.
- **A domain or subdomain** you control, e.g. `strike.yourband.com`.
- **HTTPS.** Phones only allow the camera on secure pages, and the app only installs to the home screen over HTTPS. Section 5 covers three ways to get it.

## 2. Copy the files to your server

From your own computer, upload the zip and unzip it on the server:

```bash
scp strike.zip user@your-server:~
ssh user@your-server
unzip strike.zip && cd strike
```

If `unzip` is missing, install it with `sudo apt install unzip` (Debian/Ubuntu) or `sudo dnf install unzip` (Fedora/RHEL/Oracle Linux).

## 3. Configure

```bash
cp .env.example .env
nano .env
```

| Setting | What to put |
|---|---|
| `PUBLIC_URL` | The exact HTTPS address people will use, e.g. `https://strike.yourband.com`. No trailing slash. **Set this before printing labels**, because every QR code encodes it. |
| `COOKIE_SECURE` | Leave as `true` for any HTTPS setup. Use `false` only for testing over plain `http://localhost`. |
| `STRIKE_PORT` | The port Strike listens on, on the server itself (default `3000`). Change it if something else already uses 3000. |
| `ALLOW_SIGNUP` | `true` lets anyone who reaches the site create a new team. After you've created yours, set it to `false` to keep the server private (see step 6). |

Save and exit (in nano: `Ctrl+O`, `Enter`, `Ctrl+X`).

## 4. Start Strike

```bash
sudo docker compose up -d --build
```

The first build takes 1–3 minutes. Then check it:

```bash
sudo docker ps --filter name=strike            # STATUS should say "Up"
curl -s localhost:3000/api/config              # should print {"baseUrl":"https://strike.yourband.com"}
```

At this point Strike is running but can only be reached from the server itself, because it's bound to `127.0.0.1` on purpose. The next step makes it public over HTTPS.

## 5. Put it on HTTPS

Pick **one** of these options.

### Option A: Cloudflare Tunnel (recommended)

There's nothing to open on your firewall or router, it works behind home internet, and HTTPS is automatic. It requires your domain's DNS to be on Cloudflare (the free plan is fine).

1. In the Cloudflare dashboard, go to **Zero Trust → Networks → Tunnels → Create a tunnel** and choose **Cloudflared**.
2. Name the tunnel, then copy and run the install command it shows for your server's operating system. This installs `cloudflared` as a service.
3. Under **Public Hostname**, add one:
   - **Subdomain / Domain:** e.g. `strike` / `yourband.com`
   - **Service type:** `HTTP`
   - **URL:** `localhost:3000` (or your `STRIKE_PORT`)
4. Save. Cloudflare creates the DNS record, and `https://strike.yourband.com` is live within a minute.

> **If cloudflared runs in a Docker container** and not as a service on the server, `localhost` refers to that container. Use `http://172.17.0.1:3000` as the URL instead, and in `docker-compose.yml` change `127.0.0.1:` to `172.17.0.1:` in the `ports:` line, then run `sudo docker compose up -d`.

### Option B: Caddy (automatic HTTPS on a public server)

Use this when the server has a public IP. First:
- Point a DNS **A record** for your domain at the server.
- Open ports **80** and **443** in the firewall. On cloud providers, also open them in the provider's security list or security group.

Install Caddy (https://caddyserver.com/docs/install), then put this in `/etc/caddy/Caddyfile`:

```
strike.yourband.com {
    reverse_proxy localhost:3000
}
```

```bash
sudo systemctl reload caddy
```

Caddy gets and renews the certificate automatically.

### Option C: Nginx (if you already run it)

```nginx
server {
    server_name strike.yourband.com;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
    # TLS: e.g. run  sudo certbot --nginx -d strike.yourband.com
}
```

Nginx Proxy Manager, Traefik and similar tools work the same way: proxy your domain to `http://localhost:3000`.

## 6. First sign-in

1. Open `https://strike.yourband.com`.
2. Tap **Create a team** and enter the band or team name, your name, email and a password (8+ characters). You become the team's **admin**.
3. Add your crew under **Team → + Add member**. Give each person a temporary password and share it with them; they can change it under *Team → Your account*.
   - **User:** scans and checks gear, and completes runs.
   - **Admin:** everything, including managing gear, lists, runs and the team.

**Lock it down:** while `ALLOW_SIGNUP=true`, anyone who finds the address can create their own separate team (they can't see yours). Once your team exists, close sign-ups:

```bash
sed -i 's/^ALLOW_SIGNUP=.*/ALLOW_SIGNUP=false/' .env
sudo docker compose up -d
```

The sign-in page then hides "Create a team", and new people can only join when an admin adds them.

## 7. Install on phones

- **iPhone (Safari):** open the address, tap **Share → Add to Home Screen**.
- **Android (Chrome):** open the address, tap **⋮ → Add to Home screen** (or *Install app*).

Allow camera access the first time you tap **Scan QR**.

## 8. Updating

When you get a new version of `strike.zip`:

```bash
scp strike.zip user@your-server:~          # from your computer
ssh user@your-server
cd ~ && unzip -o strike.zip                # overwrites app files; your .env is kept
cd strike && sudo docker compose up -d --build
```

Your data lives in a Docker volume and isn't affected by updates. Database changes (for example v1.1's borrowed gear and loans tables) are applied automatically on start. Back up first (section 9) anyway.

Lending between servers needs outbound HTTPS from your server to the other team's Strike. Nothing extra needs opening inbound beyond your normal HTTPS address. If a phone keeps showing the old version, close the app fully and reopen it.

## 9. Backup and restore

All data (teams, users, gear, lists, runs and scan history) is one SQLite database in the Docker volume `strike-data`.

**Back up** (writes `strike-backup-YYYY-MM-DD.tgz` to the current folder):

```bash
sudo docker run --rm -v strike-data:/d -v "$PWD":/b alpine \
  tar czf /b/strike-backup-$(date +%F).tgz -C /d .
```

Copy that file somewhere safe, or run the command daily from cron.

**Restore:**

```bash
sudo docker compose down
sudo docker run --rm -v strike-data:/d -v "$PWD":/b alpine \
  sh -c "rm -rf /d/* && tar xzf /b/strike-backup-YYYY-MM-DD.tgz -C /d"
sudo docker compose up -d
```

**Move to a new server:** back up on the old one, install on the new one (steps 2–4), restore, then point your tunnel or DNS at the new server.

## 10. Troubleshooting

| Problem | Fix |
|---|---|
| `no configuration file provided` | You're not in the `strike` folder. Run `cd ~/strike` first. |
| `env file .env not found` | Run `cp .env.example .env` and edit it (step 3). |
| `port is already allocated` | Something else uses port 3000. Set `STRIKE_PORT=3100` (for example) in `.env`, run `sudo docker compose up -d`, and use that port in your proxy or tunnel. |
| `permission denied ... docker.sock` | Prefix Docker commands with `sudo`, or add yourself to the docker group: `sudo usermod -aG docker $USER`, then log out and back in. |
| Site shows **502 / Bad gateway** | Strike isn't running or the proxy points at the wrong port. Check `sudo docker ps` and `curl -s localhost:3000/api/config`. |
| Can't stay signed in / signed out right away | You're on plain `http://` with `COOKIE_SECURE=true`. Use HTTPS, or set it to `false` only for local testing. |
| Scans have no map pin | Location needs HTTPS and permission on that phone. Open *Team → This phone* on it for the status and the exact steps for iPhone or Android. Admins: check *Team → Scan locations* is on. |
| Map pin is kilometres off | The phone has *Precise Location* off (iPhone) or gave Strike *Approximate* location (Android). Strike marks these pins as **approximate**. |
| Borrowed gear says “Couldn’t reach …” | The owner's Strike server is down or unreachable. Reports wait in a queue and retry by themselves. *Sync now* on the loan retries right away. |
| Old labels show as “Not your gear” after moving domains | Add the old address to `OWN_HOSTS` in `.env` (see `.env.example`) and restart. |
| Camera doesn't open | The page must be HTTPS, and camera permission must be allowed. On iPhone: *Settings → Safari → Camera*. |
| QR codes open the wrong address | `PUBLIC_URL` in `.env` is wrong. Fix it, run `sudo docker compose up -d`, and reprint the labels. |
| Labels print the wrong size | Print at **100% / Actual size**, not "Fit to page". On Zebra, set the driver's label size to match. |
| See what's happening | `sudo docker logs -f strike` |

**Stop Strike:** `sudo docker compose down` (the data is kept).
**Remove Strike and all its data:** `sudo docker compose down -v`. ⚠️ This permanently deletes everything.
