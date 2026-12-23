#!/bin/bash
set -e

# Deploy Riff as a systemd service on a Linux VPS.
# Usage:
#   bash setup/deploy-server.sh                          # no auth, no HTTPS
#   bash setup/deploy-server.sh --domain spec.example.com # HTTPS via Caddy
#   bash setup/deploy-server.sh --google-client-id XXX   # enable Google auth
#   bash setup/deploy-server.sh --allowed-domain foo.com # restrict to email domain
#   bash setup/deploy-server.sh --port 8080              # custom internal port
#   bash setup/deploy-server.sh --data-dir /opt/specs    # custom data directory

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"
SERVICE_NAME="riff"

# Defaults
PORT=3100
DATA_DIR="$HOME/.riff"
DOMAIN=""
GOOGLE_CLIENT_ID=""
ALLOWED_DOMAIN=""

# Parse args
while [[ $# -gt 0 ]]; do
  case $1 in
    --port) PORT="$2"; shift 2 ;;
    --data-dir) DATA_DIR="$2"; shift 2 ;;
    --domain) DOMAIN="$2"; shift 2 ;;
    --google-client-id) GOOGLE_CLIENT_ID="$2"; shift 2 ;;
    --allowed-domain) ALLOWED_DOMAIN="$2"; shift 2 ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done

echo "Riff server deploy"
echo "  Repo:   $REPO_DIR"
echo "  Port:   $PORT"
echo "  Data:   $DATA_DIR"
echo "  Domain: ${DOMAIN:-none (direct port access)}"
echo "  Auth:   ${GOOGLE_CLIENT_ID:+enabled}${GOOGLE_CLIENT_ID:-off}"
echo ""

# ── Migrate old data dir ──
OLD_DATA_DIR="$HOME/.spec-collab"
if [ -d "$OLD_DATA_DIR" ] && [ ! -d "$DATA_DIR" ] && [ "$DATA_DIR" = "$HOME/.riff" ]; then
  echo "→ Migrating $OLD_DATA_DIR → $DATA_DIR..."
  mv "$OLD_DATA_DIR" "$DATA_DIR"
fi

# ── Stop old service if exists ──
if systemctl is-active --quiet "spec-collab" 2>/dev/null; then
  echo "→ Stopping old spec-collab service..."
  sudo systemctl stop spec-collab
  sudo systemctl disable spec-collab 2>/dev/null || true
  sudo rm -f /etc/systemd/system/spec-collab.service
  sudo systemctl daemon-reload
fi

# ── Build ──

echo "→ Installing dependencies..."
cd "$REPO_DIR" && npm install --silent

echo "→ Building..."
npm run build --silent

mkdir -p "$DATA_DIR"

# ── systemd service ──

ENV_LINES="Environment=RIFF_PORT=$PORT"
ENV_LINES="$ENV_LINES\nEnvironment=RIFF_DATA_DIR=$DATA_DIR"
if [ -n "$GOOGLE_CLIENT_ID" ]; then
  ENV_LINES="$ENV_LINES\nEnvironment=GOOGLE_CLIENT_ID=$GOOGLE_CLIENT_ID"
fi
if [ -n "$ALLOWED_DOMAIN" ]; then
  ENV_LINES="$ENV_LINES\nEnvironment=RIFF_ALLOWED_DOMAIN=$ALLOWED_DOMAIN"
fi

UNIT_FILE="/etc/systemd/system/${SERVICE_NAME}.service"
echo "→ Writing systemd service to $UNIT_FILE..."

sudo tee "$UNIT_FILE" > /dev/null <<EOF
[Unit]
Description=Riff
After=network.target

[Service]
WorkingDirectory=$REPO_DIR
ExecStart=/usr/bin/node dist/index.js
Restart=always
User=$(whoami)
$(echo -e "$ENV_LINES")

[Install]
WantedBy=multi-user.target
EOF

echo "→ Enabling and starting service..."
sudo systemctl daemon-reload
sudo systemctl enable "$SERVICE_NAME"
sudo systemctl restart "$SERVICE_NAME"

sleep 2
if ! systemctl is-active --quiet "$SERVICE_NAME"; then
  echo ""
  echo "ERROR: Service failed to start."
  echo "  Check logs: sudo journalctl -u $SERVICE_NAME -n 20"
  exit 1
fi

echo "→ Riff running on port $PORT"

# ── Caddy (HTTPS reverse proxy) ──

if [ -n "$DOMAIN" ]; then
  echo ""
  echo "→ Setting up Caddy for https://$DOMAIN..."

  # Install Caddy if not present
  if ! command -v caddy &> /dev/null; then
    echo "  Installing Caddy..."
    sudo apt-get update -qq
    sudo apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg 2>/dev/null
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list > /dev/null
    sudo apt-get update -qq
    sudo apt-get install -y -qq caddy
  fi

  # Write Caddyfile — preserves any existing config for other domains
  CADDYFILE="/etc/caddy/Caddyfile"

  # Remove old spec-collab block if re-running
  if [ -f "$CADDYFILE" ] && grep -q "# spec-collab-start" "$CADDYFILE"; then
    echo "  Removing old spec-collab Caddy config..."
    sudo sed -i '/# spec-collab-start/,/# spec-collab-end/d' "$CADDYFILE"
  fi

  # Remove old riff block if re-running
  if [ -f "$CADDYFILE" ] && grep -q "# riff-start" "$CADDYFILE"; then
    echo "  Updating existing Caddy config..."
    sudo sed -i '/# riff-start/,/# riff-end/d' "$CADDYFILE"
  fi

  echo "  Writing Caddy config for $DOMAIN..."
  sudo tee -a "$CADDYFILE" > /dev/null <<EOF

# riff-start
$DOMAIN {
	reverse_proxy localhost:$PORT
}
# riff-end
EOF

  echo "  Reloading Caddy..."
  sudo systemctl enable caddy
  sudo systemctl reload caddy 2>/dev/null || sudo systemctl restart caddy

  # Wait for HTTPS cert provisioning
  echo "  Waiting for HTTPS certificate..."
  for i in $(seq 1 15); do
    if curl -sf "https://$DOMAIN/api/auth/config" > /dev/null 2>&1; then
      echo "  HTTPS is live."
      break
    fi
    if [ "$i" -eq 15 ]; then
      echo "  WARNING: HTTPS not responding yet. Caddy may still be provisioning the cert."
      echo "  Check: sudo journalctl -u caddy -f"
    fi
    sleep 2
  done

  SERVER_URL="https://$DOMAIN"
else
  SERVER_URL="http://$(hostname -I | awk '{print $1}'):$PORT"
fi

# ── Done ──

echo ""
echo "════════════════════════════════════════════"
echo "  Riff running at $SERVER_URL"
echo ""
echo "  Status:  sudo systemctl status $SERVICE_NAME"
echo "  Logs:    sudo journalctl -u $SERVICE_NAME -f"
echo "  Stop:    sudo systemctl stop $SERVICE_NAME"
echo ""
echo "  Give collaborators this command:"
echo "    bash setup/install.sh $SERVER_URL"
echo "════════════════════════════════════════════"
