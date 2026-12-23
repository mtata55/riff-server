# Self-hosting Riff

One Linux server, two containers: Riff, and Caddy for HTTPS. Only Caddy is reachable from outside.

## DigitalOcean, from your own computer

**Experimental:** not yet proven on a real droplet. You need Node 22+ on macOS or Linux, a DigitalOcean account and a Google account.

```bash
git clone https://github.com/mtata55/riff-server && cd riff-server
node selfhost/launch.mjs
```

It creates the droplet, firewall and SSH key, installs Riff, and checks it from the server and from your computer. You do two things: paste a DigitalOcean token, and create a Google OAuth client with the redirect URI it shows you. Without `--domain` you get a free `sslip.io` address, which is fine for trying Riff; use your own domain for real work, because everyone's sign-in depends on that name.

- In a new Google project, fill in the consent screen first. While the app is in "Testing", only people you add as test users can sign in, including you.
- If it stops partway, run it again to resume.
- `node selfhost/launch.mjs --destroy` deletes the server, **including its messages and backups**, and everything else the launcher created. It touches nothing else in your account.
- The token is never saved. The Google secret goes straight to your server over SSH.
- `~/.riff-selfhost/riff/` holds the only SSH key to the server. Keep it, and keep it private.
- The first SSH connection trusts the server's key on sight, as `ssh` normally does.

## DigitalOcean, by hand

1. Create an Ubuntu 24.04 droplet, 2 GB memory, with your SSH key. Under **Add initialization scripts**, paste [`digitalocean.yaml`](digitalocean.yaml).
2. Point your domain's DNS A record at the droplet.
3. When it has booted (allow a few minutes), SSH in and run `sudo riff setup`. It shows the exact redirect URI to register with Google.

Don't put secrets in the initialization script: programs on the droplet can read it. Setup asks for them over SSH instead, so only someone with your SSH key can claim the server.

## Any other Ubuntu 24.04 server

`digitalocean.yaml` is standard cloud-init, so it should work as user data on other clouds; it has not been tested there. Open ports 22, 80 and 443 in the cloud's own firewall. On an existing server:

```bash
sudo apt install docker.io docker-buildx docker-compose-v2 git curl openssl unattended-upgrades
sudo git clone https://github.com/mtata55/riff-server.git /opt/riff
sudo ln -s /opt/riff/selfhost/riff /usr/local/bin/riff
sudo riff setup
```

## Commands

| Command | What it does |
|---|---|
| `riff setup` | Install, or change settings. Keeps existing keys and data. |
| `riff doctor` | Check security and health. Exits 1 if anything fails. |
| `riff backup` | Save all data to `/var/backups/riff`. Also runs nightly; keeps the newest 14. |
| `riff restore FILE` | Replace all data with a backup, after backing up the current data. |
| `riff update [REF]` | Back up, move to a version (default: latest `main`), and go back if it doesn't start. |
| `riff logs`, `riff status` | See what is running. |

Copy backups off the server: a lost disk takes them too. They hold all messages and specs, unencrypted, but not the settings in `/etc/riff/riff.env`. To rebuild elsewhere, run setup there and then restore; everyone signs in again.

## What the check covers

Trusted HTTPS, HTTP redirecting to it, API access refused without a login, invite-only accounts, working Google credentials, settings readable only by root, both containers read-only and without extra privileges, no unexpected listening ports, key-only SSH, automatic security updates, and a recent backup.

It runs on the server itself, so it can't see your cloud firewall or prove how the server looks from the internet.

## Limits

- Riff is built from source on the server. Releases are not signed yet; `riff update` trusts the GitHub repository.
- Riff updates are manual. Only Ubuntu packages update themselves, and may reboot the server at 04:00.
- Docker images from before this installer ran as root. To reuse an old `/data` volume, first make it owned by uid 1000.
