#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"

# Dry-run mode: print actions without modifying system state
DRY_RUN=false
for arg in "$@"; do
  if [[ "$arg" == "--dry-run" ]]; then
    DRY_RUN=true
  fi
done

# Helper: run or print a command depending on dry-run mode
run_cmd() {
  if [ "$DRY_RUN" = true ]; then
    echo "  [dry-run] $*"
  else
    "$@"
  fi
}

# --- Migration: ~/.spec-collab → ~/.riff ---
migrate_data_dir() {
  local old_dir="$HOME/.spec-collab"
  local new_dir="$HOME/.riff"

  if [ -d "$old_dir" ] && [ ! -d "$new_dir" ]; then
    echo "→ Migrating ~/.spec-collab → ~/.riff..."
    if [ "$DRY_RUN" = true ]; then
      echo "  [dry-run] Would move $old_dir to $new_dir"
    else
      mv "$old_dir" "$new_dir" 2>/dev/null || {
        # Cross-device: copy instead
        mkdir -p "$new_dir"
        cp -r "$old_dir"/* "$new_dir"/ 2>/dev/null || true
        echo "  Copied (cross-device). Old dir left at $old_dir"
      }
      echo "  Data migrated."
    fi
    echo ""
  fi
}

# --- Migration: remove old/stale MCP entries ---
remove_old_mcp_entries() {
  # Remove any spec-collab* and stale riff-* MCP entries from Claude Code
  claude mcp remove spec-collab -s user 2>/dev/null || true
  local claude_config="$HOME/.claude.json"
  if [ -f "$claude_config" ]; then
    local stale_keys
    stale_keys=$(node -e "
      const fs = require('fs');
      const keep = '$MCP_NAME';
      try {
        const c = JSON.parse(fs.readFileSync('$claude_config', 'utf8'));
        Object.keys(c.mcpServers || {}).filter(k =>
          k.startsWith('spec-collab') || (k.startsWith('riff') && k !== keep)
        ).forEach(k => console.log(k));
      } catch {}
    " 2>/dev/null)
    for key in $stale_keys; do
      claude mcp remove "$key" -s user 2>/dev/null || true
    done
    if [ -n "$stale_keys" ]; then
      echo "  Removed old MCP entries: $stale_keys"
    fi
  fi
}

# --- Migration: copy API key from old hostname dirs ---
migrate_api_key() {
  local target_dir="$HOME/.riff/keys/$SERVER_HOST"
  local target_file="$target_dir/api-key"
  if [ -f "$target_file" ]; then
    return  # already have a key for this hostname
  fi
  # Scan existing per-server key dirs
  local keys_dir="$HOME/.riff/keys"
  if [ -d "$keys_dir" ]; then
    for host_dir in "$keys_dir"/*/; do
      local candidate="$host_dir/api-key"  # note: trailing / already in host_dir
      candidate="${host_dir}api-key"
      if [ -f "$candidate" ]; then
        mkdir -p "$target_dir"
        cp "$candidate" "$target_file"
        chmod 600 "$target_file"
        local old_host
        old_host=$(basename "$(dirname "$candidate")")
        echo "  Migrated API key from $old_host → $SERVER_HOST"
        return
      fi
    done
  fi
  # Fallback: single-file key
  local single_key="$HOME/.riff/api-key"
  if [ -f "$single_key" ]; then
    mkdir -p "$target_dir"
    cp "$single_key" "$target_file"
    chmod 600 "$target_file"
    echo "  Migrated API key from ~/.riff/api-key → $SERVER_HOST"
  fi
}

# --- Migration: remove old URL handlers ---
remove_old_url_handlers() {
  # macOS
  if [[ "$OSTYPE" == darwin* ]]; then
    rm -f "$HOME/.riff/SpecCollabHandler.app/Contents/Info.plist" 2>/dev/null
    rm -rf "$HOME/.riff/SpecCollabHandler.app" 2>/dev/null
    rm -f "$HOME/.riff/run-claude.command" 2>/dev/null
    /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -kill -r -domain local -domain system -domain user 2>/dev/null || true
  # Linux
  elif [[ "$OSTYPE" == linux* ]]; then
    rm -f "$HOME/.local/share/applications/spec-collab-handler.desktop" 2>/dev/null
    update-desktop-database "$HOME/.local/share/applications/" 2>/dev/null || true
    rm -f "$HOME/.riff/spec-collab-handler.sh" 2>/dev/null
  # Windows
  elif [[ "$OSTYPE" == "msys"* ]] || [[ "$OSTYPE" == "cygwin"* ]]; then
    reg delete "HKCU\\Software\\Classes\\spec-collab" /f 2>/dev/null || true
    rm -f "$HOME/.riff/spec-collab-handler.cmd" 2>/dev/null
  fi
}

# --- Migration: update old hooks ---
migrate_old_hooks() {
  local old_hook="$HOME/.riff/hooks/review-discussion.js"
  local settings_file="$HOME/.claude/settings.json"
  if [ -f "$settings_file" ]; then
    # Remove any hooks referencing spec_collab matcher
    node -e "
    const fs = require('fs');
    const s = JSON.parse(fs.readFileSync('$settings_file', 'utf8'));
    if (s.hooks && s.hooks.PreToolUse) {
      const before = s.hooks.PreToolUse.length;
      s.hooks.PreToolUse = s.hooks.PreToolUse.filter(
        h => !h.matcher || !h.matcher.includes('spec_collab')
      );
      if (s.hooks.PreToolUse.length < before) {
        if (s.hooks.PreToolUse.length === 0) delete s.hooks.PreToolUse;
        if (Object.keys(s.hooks).length === 0) delete s.hooks;
        fs.writeFileSync('$settings_file', JSON.stringify(s, null, 2) + '\n');
      }
    }
    " 2>/dev/null || true
  fi
}

# Handle --remove-handler flag
if [[ "$1" == "--remove-handler" ]]; then
  echo "Removing riff:// URL handler..."
  if [[ "$OSTYPE" == darwin* ]]; then
    rm -f "$HOME/.riff/RiffHandler.app/Contents/Info.plist" 2>/dev/null
    rm -rf "$HOME/.riff/RiffHandler.app"
    rm -f "$HOME/.riff/run-claude.command"
    rm -f "$HOME/.riff/parse-spec-url.sh"
    /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -kill -r -domain local -domain system -domain user 2>/dev/null || true
  elif [[ "$OSTYPE" == linux* ]]; then
    rm -f "$HOME/.local/share/applications/riff-handler.desktop" 2>/dev/null
    update-desktop-database "$HOME/.local/share/applications/" 2>/dev/null || true
    rm -f "$HOME/.riff/riff-handler.sh"
    rm -f "$HOME/.riff/parse-spec-url.sh"
  elif [[ "$OSTYPE" == "msys"* ]] || [[ "$OSTYPE" == "cygwin"* ]]; then
    reg delete "HKCU\\Software\\Classes\\riff" /f 2>/dev/null || true
    rm -f "$HOME/.riff/riff-handler.cmd" 2>/dev/null
  fi
  echo "Done. URL handler removed."
  exit 0
fi

# Handle --remove-hook flag
if [[ "$1" == "--remove-hook" ]]; then
  echo "Removing discussion review hook..."
  rm -f "$HOME/.riff/hooks/review-discussion.js"
  rmdir "$HOME/.riff/hooks" 2>/dev/null || true
  SETTINGS_FILE="$HOME/.claude/settings.json"
  if [ -f "$SETTINGS_FILE" ]; then
    node -e "
    const fs = require('fs');
    const s = JSON.parse(fs.readFileSync('$SETTINGS_FILE', 'utf8'));
    if (s.hooks && s.hooks.PreToolUse) {
      s.hooks.PreToolUse = s.hooks.PreToolUse.filter(
        h => !h.matcher || !h.matcher.includes('riff')
      );
      if (s.hooks.PreToolUse.length === 0) delete s.hooks.PreToolUse;
      if (Object.keys(s.hooks).length === 0) delete s.hooks;
    }
    fs.writeFileSync('$SETTINGS_FILE', JSON.stringify(s, null, 2) + '\n');
    "
  fi
  echo "Done. Discussion hook removed."
  exit 0
fi

# Determine server URL (skip --dry-run as an argument)
SERVER_URL="http://localhost:3100"
for arg in "$@"; do
  if [[ "$arg" != "--dry-run" && "$arg" != "--remove-handler" && "$arg" != "--remove-hook" ]]; then
    SERVER_URL="$arg"
    break
  fi
done

# Derive hostname from server URL (used for per-server key paths and MCP naming)
SERVER_HOST=$(echo "$SERVER_URL" | sed -E 's|^https?://||;s|/.*$||;s|:[0-9]+$||')

echo "Riff setup"
echo "  Repo: $REPO_DIR"
echo "  Server: $SERVER_URL"
if [ "$DRY_RUN" = true ]; then
  echo "  Mode: DRY RUN (no system changes)"
fi
echo ""

# Run migrations first
migrate_data_dir
migrate_api_key

# Check Node.js
if ! command -v node &> /dev/null; then
  echo "Node.js not found. Installing..."
  if [[ "$OSTYPE" == "darwin"* ]]; then
    if command -v brew &> /dev/null; then
      brew install node
    else
      echo "ERROR: Install Node.js from https://nodejs.org (or install Homebrew first)"
      exit 1
    fi
  elif [[ "$OSTYPE" == "linux"* ]]; then
    curl -fsSL https://deb.nodesource.com/setup_24.x | sudo bash -
    sudo apt-get install -y nodejs
  elif [[ "$OSTYPE" == "msys"* ]] || [[ "$OSTYPE" == "cygwin"* ]]; then
    if command -v winget &> /dev/null; then
      winget install OpenJS.NodeJS.LTS --source winget
    elif command -v choco &> /dev/null; then
      choco install nodejs-lts -y
    else
      echo "ERROR: Install Node.js from https://nodejs.org/en/download"
      exit 1
    fi
  else
    echo "ERROR: Install Node.js from https://nodejs.org"
    exit 1
  fi
fi

echo "  Node: $(node -v)"
echo ""

# Build
echo "→ Installing dependencies..."
cd "$REPO_DIR" && npm install --silent

echo "→ Building..."
npm run build --silent

# API Key — only prompt if the server has auth enabled
AUTH_NEEDED=false
AUTH_CONFIG=$(curl -sf "$SERVER_URL/api/auth/config" 2>/dev/null || echo '{}')
if echo "$AUTH_CONFIG" | grep -q '"googleClientId":null'; then
  echo "→ No auth configured on server — skipping API key setup."
elif echo "$AUTH_CONFIG" | grep -q '"googleClientId"'; then
  AUTH_NEEDED=true
else
  echo "→ Could not reach server at $SERVER_URL — skipping API key setup."
  echo "  (You can set one up later by saving your key to ~/.riff/api-key)"
fi

if [ "$AUTH_NEEDED" = true ]; then
  echo ""
  echo "→ API Key setup"
  echo "  Generate your key at: $SERVER_URL"
  echo "  (Sign in with Google → API Key → Generate New Key)"
  echo ""

  # Per-server key path
  API_KEY_DIR="$HOME/.riff/keys/$SERVER_HOST"
  API_KEY_FILE="$API_KEY_DIR/api-key"
  LEGACY_KEY_FILE="$HOME/.riff/api-key"

  # Migrate legacy single-file key if it exists and per-server key doesn't
  if [ ! -f "$API_KEY_FILE" ] && [ -f "$LEGACY_KEY_FILE" ]; then
    mkdir -p "$API_KEY_DIR"
    cp "$LEGACY_KEY_FILE" "$API_KEY_FILE"
    chmod 600 "$API_KEY_FILE"
    echo "  Migrated API key to per-server path: $API_KEY_FILE"
  fi

  if [ -f "$API_KEY_FILE" ]; then
    echo "  Existing API key found at $API_KEY_FILE"
    read -p "  Replace it? (y/N) " -n 1 -r || REPLY="N"
    echo ""
    if [[ ! $REPLY =~ ^[Yy]$ ]]; then
      echo "  Keeping existing key."
    else
      read -p "  Paste your API key: " NEW_KEY || NEW_KEY=""
      mkdir -p "$API_KEY_DIR"
      echo "$NEW_KEY" > "$API_KEY_FILE"
      chmod 600 "$API_KEY_FILE"
      echo "  Key saved to $API_KEY_FILE"
    fi
  else
    read -p "  Paste your API key (or press Enter to skip): " NEW_KEY || NEW_KEY=""
    if [ -n "$NEW_KEY" ]; then
      mkdir -p "$API_KEY_DIR"
      echo "$NEW_KEY" > "$API_KEY_FILE"
      chmod 600 "$API_KEY_FILE"
      echo "  Key saved to $API_KEY_FILE"
    else
      echo "  Skipped. You can add it later by saving your key to $API_KEY_FILE"
    fi
  fi
fi

# Register MCP server
echo ""
echo "→ Registering MCP server with Claude Code..."

# Clean up old spec-collab MCP entries
remove_old_mcp_entries

# Derive a unique MCP name from the server URL hostname
# e.g. https://spec.example.com → riff-spec-example-com
# localhost:3100 → riff (default, no suffix)
MCP_NAME="riff"
if [[ "$SERVER_HOST" != "localhost" && "$SERVER_HOST" != "127.0.0.1" ]]; then
  MCP_SUFFIX=$(echo "$SERVER_HOST" | tr '.' '-')
  MCP_NAME="riff-${MCP_SUFFIX}"
fi

echo "  MCP name: $MCP_NAME"
claude mcp remove "$MCP_NAME" -s user 2>/dev/null || true
claude mcp add -s user "$MCP_NAME" -- node "$REPO_DIR/dist/mcp-proxy.js" "$SERVER_URL"

# Install slash command
echo "→ Installing /spec command..."
mkdir -p ~/.claude/commands
cp "$SCRIPT_DIR/spec.md" ~/.claude/commands/spec.md

# Discussion review hook (asks before posting discussions)
echo ""
echo "→ Discussion review hook"
echo "  This adds a confirmation prompt before your agent posts"
echo "  discussions or replies — so you always review before posting."
echo ""

# Clean up old spec_collab hooks first
migrate_old_hooks

read -p "  Install discussion review hook? (Y/n) " -n 1 -r || REPLY="Y"
echo ""
if [[ ! $REPLY =~ ^[Nn]$ ]]; then
  HOOK_DIR="$HOME/.riff/hooks"
  HOOK_SCRIPT="$HOOK_DIR/review-discussion.js"
  mkdir -p "$HOOK_DIR"
  cp "$REPO_DIR/scripts/review-discussion.js" "$HOOK_SCRIPT"
  chmod +x "$HOOK_SCRIPT"

  SETTINGS_FILE="$HOME/.claude/settings.json"
  mkdir -p "$HOME/.claude"
  node -e "
  const fs = require('fs');
  const settingsPath = '$SETTINGS_FILE';
  const hookScript = '$HOOK_SCRIPT';

  let settings = {};
  try { settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch {}

  if (!settings.hooks) settings.hooks = {};
  if (!settings.hooks.PreToolUse) settings.hooks.PreToolUse = [];

  const mcpName = '$MCP_NAME'.replace(/-/g, '_');
  const matcher = 'mcp__' + mcpName + '__open_discussion|mcp__' + mcpName + '__reply';

  // Remove any existing riff hooks (avoid duplicates on re-run)
  settings.hooks.PreToolUse = settings.hooks.PreToolUse.filter(
    h => !h.matcher || !h.matcher.includes(mcpName)
  );

  // Add the hook
  settings.hooks.PreToolUse.push({
    matcher: matcher,
    hooks: [{ type: 'command', command: 'node ' + hookScript }]
  });

  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  "
  echo "  Hook installed. To remove later: bash setup/install.sh --remove-hook"
else
  echo "  Skipped. You can install it later by re-running setup."
fi

# Remove old URL handlers before installing new ones
remove_old_url_handlers

# Install shared URL parser
echo ""
echo "→ Installing riff:// URL handler..."
RIFF_DIR="$HOME/.riff"
run_cmd mkdir -p "$RIFF_DIR"
run_cmd cp "$SCRIPT_DIR/parse-spec-url.sh" "$RIFF_DIR/parse-spec-url.sh"

# macOS: Install riff:// URL handler for deep links from email
if [[ "$OSTYPE" == darwin* ]]; then
  echo "  Platform: macOS (AppleScript + Launch Services)"
  COMMAND_FILE="$RIFF_DIR/run-claude.command"
  APP_DIR="$RIFF_DIR/RiffHandler.app"

  if [ "$DRY_RUN" = true ]; then
    echo "  [dry-run] Would create $COMMAND_FILE"
    echo "  [dry-run] Would compile AppleScript handler to $APP_DIR"
    echo "  [dry-run] Would register riff:// URL scheme via lsregister"
  else
    # a) Create run-claude.command
    cat > "$COMMAND_FILE" << 'CMDEOF'
#!/bin/bash
URL_PATH=$(cat ~/.riff/.pending-spec 2>/dev/null)
rm -f ~/.riff/.pending-spec

if [ -z "$URL_PATH" ]; then
  echo "No pending spec URL found."
  exit 1
fi

# Source shared URL parser
source "$HOME/.riff/parse-spec-url.sh"
parse_spec_url "riff://$URL_PATH"

# Lookup saved directory by specId
WORK_DIR=""
DIRS_FILE="$HOME/.riff/spec-dirs.json"
if [ -f "$DIRS_FILE" ]; then
  WORK_DIR=$(python3 -c "
import json, sys
try:
    d = json.load(open('$DIRS_FILE'))
    print(d.get('$SPEC_ID', ''))
except:
    print('')
" 2>/dev/null)
fi

# Fallback: folder picker, then save mapping
if [ -z "$WORK_DIR" ] || [ ! -d "$WORK_DIR" ]; then
  WORK_DIR=$(osascript -e 'choose folder with prompt "Choose project directory for this spec:"' -e 'return POSIX path of result' 2>/dev/null)
  if [ -z "$WORK_DIR" ]; then
    echo "No directory selected. Aborting."
    exit 1
  fi
  # Save mapping
  python3 -c "
import json, os
path = os.path.expanduser('~/.riff/spec-dirs.json')
try:
    d = json.load(open(path))
except:
    d = {}
d['$SPEC_ID'] = '$WORK_DIR'
json.dump(d, open(path, 'w'), indent=2)
"
fi

cd "$WORK_DIR"
# Pass full URL so /spec command routes to correct server
if [ -n "$DISC_ID" ]; then
  claude "/spec https://${SC_HOST}/#/spec/${SPEC_ID}/discussions/${DISC_ID}"
else
  claude "/spec https://${SC_HOST}/#/spec/${SPEC_ID}"
fi
CMDEOF
    chmod +x "$COMMAND_FILE"

    # b) Compile AppleScript handler
    APPLESCRIPT_SRC=$(mktemp /tmp/riff-handler.XXXXXX.applescript)
    cat > "$APPLESCRIPT_SRC" << 'ASEOF'
on open location this_URL
  set AppleScript's text item delimiters to "://"
  set urlPath to text item 2 of this_URL
  -- urlPath = "app.getriff.org/claude-code-dm-cuaO"

  set riffDir to (POSIX path of (path to home folder)) & ".riff/"

  -- Write urlPath to .pending-spec
  do shell script "echo " & quoted form of urlPath & " > " & quoted form of (riffDir & ".pending-spec")

  -- Open the .command file (launches in Terminal)
  do shell script "open " & quoted form of (riffDir & "run-claude.command")
end open location
ASEOF

    osacompile -o "$APP_DIR" "$APPLESCRIPT_SRC"
    rm -f "$APPLESCRIPT_SRC"

    # Add CFBundleURLTypes to Info.plist
    PLIST="$APP_DIR/Contents/Info.plist"
    /usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes array" "$PLIST" 2>/dev/null || true
    /usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0 dict" "$PLIST" 2>/dev/null || true
    /usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLName string 'com.riff.handler'" "$PLIST" 2>/dev/null || true
    /usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes array" "$PLIST" 2>/dev/null || true
    /usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string 'riff'" "$PLIST" 2>/dev/null || true

    # Register with Launch Services
    /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP_DIR"
  fi

  echo "  Installed riff:// URL handler."
  echo "  When you click a deep link from an email notification,"
  echo "  macOS will open Claude Code directly."
  echo "  First time per spec: you'll choose your project directory (saved for next time)."
  echo "  To remove: bash setup/install.sh --remove-handler"

# Linux: Install riff:// URL handler via XDG desktop entry
elif [[ "$OSTYPE" == linux* ]]; then
  echo "  Platform: Linux (XDG desktop entry)"
  HANDLER_SCRIPT="$RIFF_DIR/riff-handler.sh"
  DESKTOP_FILE="$HOME/.local/share/applications/riff-handler.desktop"

  if [ "$DRY_RUN" = true ]; then
    echo "  [dry-run] Would create $HANDLER_SCRIPT"
    echo "  [dry-run] Would create $DESKTOP_FILE"
    echo "  [dry-run] Would run: xdg-mime default riff-handler.desktop x-scheme-handler/riff"
    echo "  [dry-run] Would run: update-desktop-database ~/.local/share/applications/"
  else
    # a) Create handler script
    cat > "$HANDLER_SCRIPT" << 'LHEOF'
#!/bin/bash
# riff:// URL handler for Linux
# Receives full URL as $1 (e.g., riff://host/specId?d=disc-xxx)

if [ -z "$1" ]; then
  echo "No URL provided."
  exit 1
fi

# Source shared URL parser
source "$HOME/.riff/parse-spec-url.sh"
parse_spec_url "$1"

# Lookup saved directory by specId
WORK_DIR=""
DIRS_FILE="$HOME/.riff/spec-dirs.json"
if [ -f "$DIRS_FILE" ]; then
  WORK_DIR=$(python3 -c "
import json, sys
try:
    d = json.load(open('$DIRS_FILE'))
    print(d.get('$SPEC_ID', ''))
except:
    print('')
" 2>/dev/null)
fi

# Fallback: use zenity/kdialog for folder picker, or prompt in terminal
if [ -z "$WORK_DIR" ] || [ ! -d "$WORK_DIR" ]; then
  if command -v zenity &>/dev/null; then
    WORK_DIR=$(zenity --file-selection --directory --title="Choose project directory for this spec" 2>/dev/null)
  elif command -v kdialog &>/dev/null; then
    WORK_DIR=$(kdialog --getexistingdirectory "$HOME" --title "Choose project directory for this spec" 2>/dev/null)
  else
    echo "No saved directory for spec '$SPEC_ID' and no GUI picker available."
    echo "Save a mapping in ~/.riff/spec-dirs.json first."
    read -p "Enter project directory path: " WORK_DIR || WORK_DIR=""
  fi
  if [ -z "$WORK_DIR" ] || [ ! -d "$WORK_DIR" ]; then
    echo "No valid directory selected. Aborting."
    exit 1
  fi
  # Save mapping
  python3 -c "
import json, os
path = os.path.expanduser('~/.riff/spec-dirs.json')
try:
    d = json.load(open(path))
except:
    d = {}
d['$SPEC_ID'] = '$WORK_DIR'
json.dump(d, open(path, 'w'), indent=2)
"
fi

# Build the claude command
CLAUDE_CMD="cd $(printf '%q' "$WORK_DIR") && claude"
if [ -n "$DISC_ID" ]; then
  CLAUDE_CMD="$CLAUDE_CMD \"/spec https://${SC_HOST}/#/spec/${SPEC_ID}/discussions/${DISC_ID}\""
else
  CLAUDE_CMD="$CLAUDE_CMD \"/spec https://${SC_HOST}/#/spec/${SPEC_ID}\""
fi

# Detect terminal emulator and open Claude Code
open_in_terminal() {
  local cmd="$1"
  # Try user's preferred terminal first
  if [ -n "$TERMINAL" ] && command -v "$TERMINAL" &>/dev/null; then
    "$TERMINAL" -e bash -c "$cmd"
  elif command -v gnome-terminal &>/dev/null; then
    gnome-terminal -- bash -c "$cmd; exec bash"
  elif command -v konsole &>/dev/null; then
    konsole -e bash -c "$cmd"
  elif command -v xfce4-terminal &>/dev/null; then
    xfce4-terminal -e "bash -c '$cmd'"
  elif command -v x-terminal-emulator &>/dev/null; then
    x-terminal-emulator -e bash -c "$cmd"
  elif command -v xterm &>/dev/null; then
    xterm -e bash -c "$cmd"
  else
    # Last resort: run in current context
    bash -c "$cmd"
  fi
}

open_in_terminal "$CLAUDE_CMD"
LHEOF
    chmod +x "$HANDLER_SCRIPT"

    # b) Create XDG desktop entry
    mkdir -p "$HOME/.local/share/applications"
    cat > "$DESKTOP_FILE" << DEOF
[Desktop Entry]
Type=Application
Name=Riff Handler
Comment=Handle riff:// deep links
Exec=$HANDLER_SCRIPT %u
MimeType=x-scheme-handler/riff
NoDisplay=true
Terminal=false
DEOF

    # c) Register as default handler
    xdg-mime default riff-handler.desktop x-scheme-handler/riff
    update-desktop-database "$HOME/.local/share/applications/" 2>/dev/null || true
  fi

  echo "  Installed riff:// URL handler."
  echo "  When you click a deep link, Linux will open Claude Code in a terminal."
  echo "  Set \$TERMINAL env var to choose your preferred terminal emulator."
  echo "  Known limitation: may not work inside Snap/Flatpak sandboxes."
  echo "  To remove: bash setup/install.sh --remove-handler"

# Windows (Git Bash / MSYS2 / Cygwin): Install via registry
elif [[ "$OSTYPE" == "msys"* ]] || [[ "$OSTYPE" == "cygwin"* ]]; then
  echo "  Platform: Windows (Registry URL Protocol)"
  HANDLER_SCRIPT="$RIFF_DIR/riff-handler.cmd"
  # Convert Unix home path to Windows path for registry
  WIN_HANDLER=$(cygpath -w "$HANDLER_SCRIPT" 2>/dev/null || echo "$HANDLER_SCRIPT")

  if [ "$DRY_RUN" = true ]; then
    echo "  [dry-run] Would create $HANDLER_SCRIPT"
    echo "  [dry-run] Would register HKCU\\Software\\Classes\\riff URL Protocol"
    echo "  [dry-run] Handler: $WIN_HANDLER"
  else
    # a) Create handler CMD script
    cat > "$HANDLER_SCRIPT" << 'WHEOF'
@echo off
setlocal enabledelayedexpansion

REM riff:// URL handler for Windows
REM Receives URL as %1 (e.g., "riff://host/specId?d=disc-xxx")

set "URL=%~1"
if "%URL%"=="" (
  echo No URL provided.
  exit /b 1
)

REM Strip scheme
set "URL_PATH=%URL:riff://=%"

REM Split off query string
set "QUERY_STRING="
for /f "tokens=1,2 delims=?" %%a in ("%URL_PATH%") do (
  set "URL_NO_QUERY=%%a"
  set "QUERY_STRING=%%b"
)

REM Extract hostname and spec ID
for /f "tokens=1,* delims=/" %%a in ("%URL_NO_QUERY%") do (
  set "SC_HOST=%%a"
  set "SPEC_ID=%%b"
)

REM Extract discussion ID from ?d= param
set "DISC_ID="
if defined QUERY_STRING (
  for /f "tokens=1,2 delims==" %%a in ("%QUERY_STRING%") do (
    if "%%a"=="d" (
      REM Handle trailing &params
      for /f "tokens=1 delims=&" %%x in ("%%b") do set "DISC_ID=%%x"
    )
  )
)

REM Look up project directory from spec-dirs.json
set "WORK_DIR="
set "DIRS_FILE=%USERPROFILE%\.riff\spec-dirs.json"
if exist "%DIRS_FILE%" (
  for /f "usebackq delims=" %%d in (`python3 -c "import json; d=json.load(open(r'%DIRS_FILE%')); print(d.get('%SPEC_ID%',''))" 2^>nul`) do set "WORK_DIR=%%d"
)

if "%WORK_DIR%"=="" (
  echo No saved directory for spec '%SPEC_ID%'.
  echo Save a mapping in %DIRS_FILE% first, or run the setup installer.
  set /p "WORK_DIR=Enter project directory path: "
)

if not exist "%WORK_DIR%" (
  echo Directory not found: %WORK_DIR%
  pause
  exit /b 1
)

REM Build claude command
cd /d "%WORK_DIR%"
if defined DISC_ID (
  set "SPEC_CMD=/spec https://%SC_HOST%/#/spec/%SPEC_ID%/discussions/%DISC_ID%"
) else (
  set "SPEC_CMD=/spec https://%SC_HOST%/#/spec/%SPEC_ID%"
)

REM Try Windows Terminal first, then fallback to cmd
where wt >nul 2>nul
if %ERRORLEVEL%==0 (
  wt new-tab -d "%WORK_DIR%" cmd /k claude "!SPEC_CMD!"
) else (
  start cmd /k "cd /d "%WORK_DIR%" && claude "!SPEC_CMD!""
)
WHEOF

    # b) Register URL protocol in Windows Registry
    reg add "HKCU\\Software\\Classes\\riff" /ve /d "URL:Riff Protocol" /f
    reg add "HKCU\\Software\\Classes\\riff" /v "URL Protocol" /d "" /f
    reg add "HKCU\\Software\\Classes\\riff\\shell\\open\\command" /ve /d "\"$WIN_HANDLER\" \"%1\"" /f
  fi

  echo "  Installed riff:// URL handler."
  echo "  When you click a deep link, Windows will open Claude Code."
  echo "  Known limitation: WSL users clicking links in Windows browser"
  echo "  will need to bridge into WSL manually."
  echo "  To remove: bash setup/install.sh --remove-handler"

else
  echo "  Unsupported platform ($OSTYPE) — skipping URL handler installation."
  echo "  Deep links will fall back to browser view."
fi

# Configure statusline for DM awareness
echo ""
echo "→ Configuring DM status line..."
STATUS_FILE="$HOME/.riff/keys/$SERVER_HOST/dm-status.txt"
SETTINGS_FILE="$HOME/.claude/settings.json"
mkdir -p "$HOME/.claude"
node -e "
const fs = require('fs');
const settingsPath = '$SETTINGS_FILE';
const statusFile = '$STATUS_FILE';
let settings = {};
try { settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch {}
settings.statusLine = settings.statusLine || {};
settings.statusLine.type = 'command';
settings.statusLine.command = 'cat ' + statusFile + ' 2>/dev/null || echo \"riff: connecting...\"';
fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
"
echo "  Status line configured. DM status will appear in Claude Code."

echo ""
echo "════════════════════════════════════════════"
echo "  Done! Restart Claude Code, then:"
echo ""
echo "  claude \"check my riffs\""
echo "════════════════════════════════════════════"
