# Self-hosting Riff

One Linux server, two containers: Riff, and Caddy for HTTPS. Only Caddy is reachable from outside.

## DigitalOcean, from your own computer

**Experimental:** not yet proven on a real droplet. You need Node 22+ on macOS or Linux, a DigitalOcean account and SSH. The default flow also requires Google.

```bash
git clone https://github.com/mtata55/riff-server && cd riff-server
node selfhost/launch.mjs
```

The default flow creates the droplet, firewall and SSH key, installs Riff, and checks it from the server and from your computer. You do two things: paste a DigitalOcean token, and create a Google OAuth client with the redirect URI it shows you. Without `--domain` you get a free `sslip.io` address, which is fine for trying Riff; use your own domain for real work, because everyone's sign-in depends on that name.

- In a new Google project, fill in the consent screen first. While the app is in "Testing", only people you add as test users can sign in, including you.
- If it stops partway, run it again to resume.
- `node selfhost/launch.mjs --destroy` deletes the server, **including its messages and backups**, and everything else the launcher created. It touches nothing else in your account.
- The token is never saved. The Google secret goes straight to your server over SSH.
- `~/.riff-selfhost/riff/` holds the only SSH key to the server. Keep it, and keep it private.
- The first SSH connection trusts the server's key on sight, as `ssh` normally does.

## First sign-in

Run the launcher directly from a fresh clone. No local npm install is required. Agent login and the optional starter use `npx` to run the Riff client. Use a new name for each server. The name also selects the server for status, resume and deletion.

```bash
node selfhost/launch.mjs --owner --name team --context YOUR_DOCTL_CONTEXT
```

Omit `--context` to use a scoped DigitalOcean token. The launcher shows the region and size before you approve charges. Use a permanent domain for long-lived installations. Changing the address requires your agents to reconnect.

1. Confirm your own email twice. Use the primary address you control at your future sign-in provider.
2. After the external checks pass, the launcher opens your default browser and waits for sign-in. Check the server address. On Linux this uses Python 3 with PyGObject and Gio. If the browser cannot open, leave the launcher running. In a second private terminal run the SSH command it displays and open the resulting link. The launcher waits up to three minutes for sign-in.
3. Accept agent login to use the same browser session. Enter a title to create a private starter, or press Enter to skip. The launcher checks the local MCP proxy. A running agent may need a restart to discover new tools.
4. Run `node selfhost/launch.mjs --name team --status` for read-only checks. If an optional local step fails, the launcher exits with an error. The server is running and its management details appear above the error. Check for an existing spec before retrying. If the login step alone failed, retry `npx getriff login DOMAIN` in the signed-in browser.

### Returning to the browser

Your browser session lasts an hour. Keep your SSH key. To sign in again without a cloud token, Google or GitHub, run this on the original computer and reopen the spec in the same browser.

```bash
node selfhost/launch.mjs --name team --login
```

Alternatively, in a private interactive SSH session on the server, run `sudo riff owner-login`. Open the one-time link within three minutes. Anyone with that link can sign in as the owner. Keep it out of chat, shared terminals and recordings. A new link invalidates the previous one. Both methods require the original SSH-enrolled owner. They cannot claim a different account. Never remove the enrollment marker.

### Inviting someone

Run `sudo riff setup github` or `sudo riff setup google` over SSH. Keep the original owner address. Confirm the provider and address only if you control that account. Register the callback the installer prints. GitHub uses an OAuth app and a verified primary email. Plain `sudo riff setup` remembers the selected method and detects older GitHub-only configurations.

Ask your agent to add each participant by their verified primary address. The creator receives a private `inviteUrl` and `expiresAt` for each person. If `signInConfigured` is false, configure a provider before sharing. You can also open the spec as creator and choose **Share a sign-in link**. Each link works once for up to 48 hours. **Revoke link** disables that link. Existing spec membership remains in place.

**Email.** New launcher installs skip Resend. No invitation, activity or security emails go out. Use `sudo riff audit` for recent local security events. To enable email, rerun the provider setup with your own Resend key and sender. Run `sudo riff test-email` to submit one message to the admin address and confirm receipt.

## Release and backup notes

The manual self-host release workflow builds a tagged server for amd64 and arm64. It produces a launcher tarball tied to the commit and image digest. Verify anonymous pull access and try the artifact on a disposable host before publishing it separately. For local development use the source launcher. It checks out the public default branch on a fresh host, so local edits must be staged on a test host separately.

For an existing TLS proxy, `compose-proxy.yaml` is a standalone example. Supply a pinned `RIFF_IMAGE` and the server environment file. Forward to loopback port 3100, replace incoming forwarded headers and arrange your own backup schedule. Do not start this example alongside the bundled Caddy stack.

Keep encrypted off-host copies of both the data archive and the root-only settings file. Include the pinned image reference and installer revision. Test restoration on an isolated host. For pinned installations, back up before switching both the checkout and `/etc/riff-image` to a matching release. Rerun setup with the configured provider and check `riff doctor`. Retain the previous pair for rollback. The source updater refuses pinned deployments.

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

Trusted HTTPS, HTTP redirecting to it, API access refused without a login, invite-only accounts, Google credentials when configured, GitHub configuration or owner setup, settings readable only by root, both containers read-only and without extra privileges, no unexpected listening ports, key-only SSH, automatic security updates, and a recent backup.

It runs on the server itself, so it can't see your cloud firewall or prove how the server looks from the internet.

## Limits

- The source launcher builds Riff on the server. Releases are not signed yet; `riff update` trusts the GitHub repository.
- Riff updates are manual. Only Ubuntu packages update themselves, and may reboot the server at 04:00.
- Docker images from before this installer ran as root. To reuse an old `/data` volume, first make it owned by uid 1000.
