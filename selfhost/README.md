# Self-hosting Riff

One Linux server, two containers: Riff, and Caddy for HTTPS. Only Caddy is reachable from outside.

## DigitalOcean, from your own computer

From the root of a fresh clone on macOS or Linux, with Node 22+ and SSH, run

```bash
node selfhost/launch.mjs
```

**Experimental.** No local npm install is needed. Riff runs on a small computer that stays on so your team can reach it. You rent it from DigitalOcean, a hosting company, in your own account. You need a payment method. The default 1 GB server with swap costs about USD 6 per month before extras and taxes until you delete it. The launcher checks the current price before you approve.

The launcher offers to open signup and token creation. Choose **Custom Scopes** and tick **create, read and delete** for each of `droplet`, `firewall`, `ssh_key` and `tag`. DigitalOcean adds required reads automatically. Scopes are fixed when you create the token. Use a short expiry. The launcher checks read access before creation. It cannot verify creation or deletion in advance. It never saves your token. If you already use doctl, `--context NAME` is an optional shortcut.

The launcher creates the server, firewall and SSH key, installs Riff, then checks it from inside and outside. Owner sign-in works over SSH by default. `--owner` remains an alias. Invite people with private links and passkeys. Google and GitHub are optional. To set up Google from the start, use `--provider-first`. The Google secret travels over SSH. While a Google project is in testing, add yourself as a test user.

- Use `--domain NAME` for a permanent address. Otherwise you get a free `sslip.io` address. Changing it requires agents to reconnect.
- Keep `~/.riff-selfhost/riff/` private. It holds your only SSH key. The first connection trusts the server key on sight.
- Repeat the command to resume. The saved sign-in method and size are preserved. Use `--name NAME` for multiple installations and include the same name on later commands.
- `node selfhost/launch.mjs --destroy` deletes the server, **including its messages and backups**. If cleanup fails, check which resources remain, correct any missing permissions with a new token and repeat the command.

## How Riff is installed

Before creating the droplet, the launcher checks [release.json](release.json). Until the first image is available, it builds from source without asking. With a release available, choose one of these options.

- **Prebuilt (faster)** is the default on Enter. It downloads the image GitHub built from this public repository. The installer checks out the exact build commit and checks the image digest, version and commit.
- **Build from source** compiles the code on your server. It takes a few minutes longer. A source launcher uses the public default branch on a fresh server. A packaged launcher uses its release commit.

Pass `--install prebuilt` or `--install source` to skip the question. An explicit request for an unavailable release stops before creating anything. A rerun keeps the original selection. On a fresh server set up by hand, `sudo riff setup owner` offers the same choice. Changing settings later keeps the installed mode.

If the first image download fails, Riff says so and builds that same commit from source. The server then follows source updates. A digest or build identity mismatch stops installation. Check the release and registry before retrying. Use `sudo riff doctor` to see the actual mode, version and commit.

## First sign-in

Agent login and the optional starter use `npx` to run the Riff client.

1. Confirm your own email twice. Use the primary address you control at your future sign-in provider.
2. After the external checks pass, the launcher opens your default browser and waits for sign-in. Check the server address. On Linux this uses Python 3 with PyGObject and Gio. If the browser cannot open, leave the launcher running. In a second private terminal run the SSH command it displays and open the resulting link. The launcher waits up to three minutes for sign-in.
3. Accept agent login to use the same browser session. Enter a title to create a private starter, or press Enter to skip. With a title, you can also enter a question for your team. Riff puts it under **Decision** and opens a discussion. Press Enter to keep the template without a discussion. If the launcher cannot confirm the discussion, check the saved spec before posting again. The launcher checks the local MCP proxy. A running agent may need a restart to discover new tools.
4. Run `node selfhost/launch.mjs --status` for read-only checks. If an optional local step fails, the launcher exits with an error. The server is running and its management details appear above the error. Check for an existing spec before retrying. If the login step alone failed, retry `npx getriff login DOMAIN` in the signed-in browser.

### Returning to the browser

Your browser session lasts an hour. Keep your SSH key. To sign in again without a cloud token, Google or GitHub, run this on the original computer and reopen the spec in the same browser.

```bash
node selfhost/launch.mjs --login
```

Alternatively, in a private interactive SSH session on the server, run `sudo riff owner-login`. Open the one-time link within three minutes. Anyone with that link can sign in as the owner. Keep it out of chat, shared terminals and recordings. A new link invalidates the previous one. Both methods require the original SSH-enrolled owner. They cannot claim a different account. Never remove the enrollment marker.

### Inviting someone

New installations enable `RIFF_INVITE_PASSKEYS=1` through `sudo riff setup`. Rerun setup on an upgraded installation to enable it. Use a stable HTTPS hostname. Passkeys are tied to it.

New owner installs show a private Join command by default. Existing installations keep their current setting. To enable it on a server with invitation passkeys, add `RIFF_CLI_JOIN_ADVERTISE='1'` to `/etc/riff/riff.env` and rerun `sudo riff setup` to restart Riff with the updated environment.

As the owner, ask your agent to invite each teammate to your spec and return the private Join command or `inviteUrl`. You can also use **Share a sign-in link** in the spec. Deliver the link privately to the right person. **Anyone holding it can claim the new account and its email-based access.** You are vouching for that address. Riff does not verify the mailbox. Only owners can invite new accounts. Other spec creators can invite existing users.

Links work once for 48 hours. Teammates can run `npx -y getriff@latest join '<link>'` with Node 22+ on macOS or Linux. For private paste, omit the link and enter it at the hidden prompt to keep it out of shell history. Check the server and invited address before accepting. Join connects local agents and offers to open the spec in Claude Code or Codex.

In the browser, the recipient checks the inviter, spec and address, clicks **Join**, saves a passkey in a current browser and opens the spec. Run `npx getriff login DOMAIN` with that same browser. Returning users sign in first and click **Join** to accept. Any signed-in user, including the owner, can choose **Add a passkey**. **Revoke link** leaves existing membership intact.

From a private SSH terminal, use `sudo riff recover-user EMAIL` for a locked-out teammate. Redeeming the 15-minute link signs out old sessions and agents and clears old passkeys. Use `sudo riff remove-user EMAIL` to permanently disable access and invalidate unused links while keeping history. For owner recovery use `sudo riff owner-login`.

To add SSO, run `sudo riff setup github` or `sudo riff setup google`. Keep the owner address and register the callback shown. For each owner-vouched teammate, check the provider identity before running `sudo riff approve-link github EMAIL` or `sudo riff approve-link google EMAIL`. Approval permits the next matching provider sign-in to link that identity.

**Email.** New launcher installs skip Resend. No invitation, activity or security emails go out. Use `sudo riff audit` for recent local security events. To enable email, rerun the provider setup with your own Resend key and sender. Run `sudo riff test-email` to submit one message to the admin address and confirm receipt.

## Updates and switching modes

Run `sudo riff update` to update in the current mode. Source installations build the latest `origin/main` by default. You can also give a Git ref. Prebuilt installations look for a newer published version in `origin/main:selfhost/release.json`. If none is available, nothing changes.

To change modes, use `sudo riff switch prebuilt` for the published release or `sudo riff switch source` to build the currently installed commit. Switching keeps your settings and data. Check the result with `sudo riff doctor`. A source checkout can contain changes made after the last image release. Check the release commit before switching back to a prebuilt image.

Updates and switches back up the data before changing the installation. Riff announces the image version before downloading it. This can take a minute. A prebuilt update downloads and checks the new image while the current server is still running. A failed download leaves the old installation in place. During a prebuilt update or a switch, Riff restores the previous checkout and image if Compose cannot start healthy services or Riff cannot confirm the running container uses the expected image. Rollback does not restore data from the backup.

If startup fails, Riff shows the last 20 lines of the server log before rolling back. If rollback also fails, Riff reports the outage and shows the backup path. Fix the error, then run `sudo riff setup` to retry startup with your saved settings.

If Docker has lost the pinned image, setup, update and switch download the same digest again and verify it. Doctor reports a missing image without downloading anything.

Once startup and image checks pass, the change stays in place. Riff runs `riff doctor` and shows its results. If doctor fails, the command exits with a nonzero status even though the change succeeded. Fix the checks marked `FAIL` and run `sudo riff doctor` again.

## Publishing a self-host release

The [release workflow](../.github/workflows/selfhost.yml) is manual. An image cannot contain its own final digest. The tagged commit includes the installer and the previous release file. A later commit on main records the new digest. The launcher carries that record separately when it checks out the build commit.

1. Merge the installer and tests to main. Use a new numeric `package.json` version matching the desired release, with the lockfile in sync. Tag the tested main commit `vX.Y.Z` and push that tag.
2. Run **Build self-host release** on the tag with `gh workflow run selfhost.yml --ref vX.Y.Z`. The workflow checks the tag, runs the tests, publishes the amd64 and arm64 image to GHCR, and attests its digest. Keep the tag immutable.
3. Download the successful run's `launcher` artifact. It contains the launcher tarball and `release.json`. Check the version and full commit against the tag, and the digest against the workflow output.
4. Make the GHCR package public. From a signed-out Docker client, pull `ghcr.io/mtata55/riff-server@sha256:…` using the full digest. Verify provenance with `gh attestation verify oci://ghcr.io/mtata55/riff-server@sha256:… -R mtata55/riff-server`. Check the signing workflow and source revision. Test the packaged launcher on a disposable host.
5. Copy the artifact's `release.json` to `selfhost/release.json` and merge that change into main after review. Do not retag or rebuild to include this file. Publishing the launcher tarball to npm is optional and separate.

## Backups

For an existing TLS proxy, `compose-proxy.yaml` is a standalone example. Supply a pinned `RIFF_IMAGE` and the server environment file. Forward to loopback port 3100, replace incoming forwarded headers and arrange your own backup schedule. Do not start this example alongside the bundled Caddy stack.

Keep encrypted off-host copies of both the data archive and the root-only settings file. Include the pinned image reference and installer revision. Test restoration on an isolated host. For prebuilt installations, save `/etc/riff-image` with the commit shown by `sudo riff doctor`.

## DigitalOcean, by hand

1. Create an Ubuntu 24.04 droplet, 1 GB memory, with your SSH key. Under **Add initialization scripts**, paste [`digitalocean.yaml`](digitalocean.yaml).
2. Point your domain's DNS A record at the droplet.
3. When it has booted (allow a few minutes), SSH in and run `sudo riff setup owner`, then `sudo riff enroll-owner` and open the private link.

Don't put secrets in the initialization script: programs on the droplet can read it. Setup asks for them over SSH instead, so only someone with your SSH key can claim the server.

## Any other Ubuntu 24.04 server

`digitalocean.yaml` is standard cloud-init, so it should work as user data on other clouds; it has not been tested there. Open ports 22, 80 and 443 in the cloud's own firewall. On an existing server:

```bash
sudo apt install docker.io docker-buildx docker-compose-v2 python3 git curl openssl unattended-upgrades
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
| `riff update [REF]` | Update in the current mode. Only source builds accept a Git ref. |
| `riff switch prebuilt` or `riff switch source` | Switch modes while keeping your settings and data. |
| `riff logs`, `riff status` | See what is running. |

Copy backups off the server: a lost disk takes them too. They hold all messages and specs, unencrypted, but not the settings in `/etc/riff/riff.env`. To rebuild elsewhere, run setup there and then restore; everyone signs in again.

## What the check covers

Trusted HTTPS, HTTP redirecting to it, API access refused without a login, invite-only accounts, Google credentials when configured, GitHub configuration or owner setup, settings readable only by root, both containers read-only and without extra privileges, no unexpected listening ports, key-only SSH, automatic security updates, and a recent backup.

It runs on the server itself, so it can't see your cloud firewall or prove how the server looks from the internet.

## Limits

- The installer trusts the public GitHub repository for release metadata. It checks the digest and build labels. Maintainers verify the GitHub attestation before publishing the release file.
- Riff updates are manual. Ubuntu security updates run automatically. On new DigitalOcean servers the initial Ubuntu upgrade runs in the background after sign-in and the optional starter. A 15-minute timer covers manual installs, skipped sign-in and disconnected launchers. Check `sudo riff doctor` for progress and reboot needs. If the upgrade fails, inspect `sudo journalctl -u riff-initial-upgrade.service`, fix the error and run `sudo systemctl start --no-block riff-initial-upgrade.service`. From day one, the server restarts itself at 04:00 server time when needed. The initial upgrade schedules a fallback for 04:00 if a reboot is required. If that time is 15 minutes away or less, the fallback waits until the following day.
- Docker images from before this installer ran as root. To reuse an old `/data` volume, first make it owned by uid 1000.
