#!/bin/bash
# Install riff:// URL handler for deep links from email notifications.
# Called by `getriff login` after auth is complete.
# Usage: bash setup/install-url-handler.sh
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
RIFF_DIR="$HOME/.riff"
mkdir -p "$RIFF_DIR"
cp "$SCRIPT_DIR/parse-spec-url.sh" "$RIFF_DIR/parse-spec-url.sh"

# --- Remove old spec-collab branded handlers ---
if [[ "$OSTYPE" == darwin* ]]; then
  rm -rf "$HOME/.riff/SpecCollabHandler.app" 2>/dev/null || true
elif [[ "$OSTYPE" == linux* ]]; then
  rm -f "$HOME/.local/share/applications/spec-collab-handler.desktop" 2>/dev/null
  rm -f "$HOME/.riff/spec-collab-handler.sh" 2>/dev/null
elif [[ "$OSTYPE" == "msys"* ]] || [[ "$OSTYPE" == "cygwin"* ]]; then
  reg delete "HKCU\\Software\\Classes\\spec-collab" /f 2>/dev/null || true
  rm -f "$HOME/.riff/spec-collab-handler.cmd" 2>/dev/null
fi

# --- macOS ---
if [[ "$OSTYPE" == darwin* ]]; then
  COMMAND_FILE="$RIFF_DIR/run-claude.command"
  APP_DIR="$RIFF_DIR/RiffHandler.app"

  cat > "$COMMAND_FILE" << 'CMDEOF'
#!/bin/bash
URL_PATH=$(cat ~/.riff/.pending-spec 2>/dev/null)
rm -f ~/.riff/.pending-spec

if [ -z "$URL_PATH" ]; then
  echo "No pending spec URL found."
  exit 1
fi

source "$HOME/.riff/parse-spec-url.sh"
parse_spec_url "riff://$URL_PATH"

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

if [ -z "$WORK_DIR" ] || [ ! -d "$WORK_DIR" ]; then
  WORK_DIR=$(osascript -e 'choose folder with prompt "Choose project directory for this spec:"' -e 'return POSIX path of result' 2>/dev/null)
  if [ -z "$WORK_DIR" ]; then
    echo "No directory selected. Aborting."
    exit 1
  fi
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
if [ -n "$DISC_ID" ]; then
  claude "/spec https://${SC_HOST}/#/spec/${SPEC_ID}/discussions/${DISC_ID}"
else
  claude "/spec https://${SC_HOST}/#/spec/${SPEC_ID}"
fi
CMDEOF
  chmod +x "$COMMAND_FILE"

  APPLESCRIPT_SRC=$(mktemp /tmp/riff-handler.XXXXXX.applescript)
  cat > "$APPLESCRIPT_SRC" << 'ASEOF'
on open location this_URL
  set AppleScript's text item delimiters to "://"
  set urlPath to text item 2 of this_URL
  set riffDir to (POSIX path of (path to home folder)) & ".riff/"
  do shell script "echo " & quoted form of urlPath & " > " & quoted form of (riffDir & ".pending-spec")
  do shell script "open " & quoted form of (riffDir & "run-claude.command")
end open location
ASEOF

  osacompile -o "$APP_DIR" "$APPLESCRIPT_SRC"
  rm -f "$APPLESCRIPT_SRC"

  PLIST="$APP_DIR/Contents/Info.plist"
  /usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes array" "$PLIST" 2>/dev/null || true
  /usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0 dict" "$PLIST" 2>/dev/null || true
  /usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLName string 'com.riff.handler'" "$PLIST" 2>/dev/null || true
  /usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes array" "$PLIST" 2>/dev/null || true
  /usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string 'riff'" "$PLIST" 2>/dev/null || true
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP_DIR"

  echo "  riff:// URL handler installed (macOS)"

# --- Linux ---
elif [[ "$OSTYPE" == linux* ]]; then
  HANDLER_SCRIPT="$RIFF_DIR/riff-handler.sh"
  DESKTOP_FILE="$HOME/.local/share/applications/riff-handler.desktop"

  cat > "$HANDLER_SCRIPT" << 'LHEOF'
#!/bin/bash
if [ -z "$1" ]; then exit 1; fi
source "$HOME/.riff/parse-spec-url.sh"
parse_spec_url "$1"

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

if [ -z "$WORK_DIR" ] || [ ! -d "$WORK_DIR" ]; then
  if command -v zenity &>/dev/null; then
    WORK_DIR=$(zenity --file-selection --directory --title="Choose project directory for this spec" 2>/dev/null)
  elif command -v kdialog &>/dev/null; then
    WORK_DIR=$(kdialog --getexistingdirectory "$HOME" --title "Choose project directory for this spec" 2>/dev/null)
  else
    read -p "Enter project directory path: " WORK_DIR || WORK_DIR=""
  fi
  if [ -z "$WORK_DIR" ] || [ ! -d "$WORK_DIR" ]; then exit 1; fi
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
if [ -n "$DISC_ID" ]; then
  CLAUDE_CMD="cd $(printf '%q' "$WORK_DIR") && claude \"/spec https://${SC_HOST}/#/spec/${SPEC_ID}/discussions/${DISC_ID}\""
else
  CLAUDE_CMD="cd $(printf '%q' "$WORK_DIR") && claude \"/spec https://${SC_HOST}/#/spec/${SPEC_ID}\""
fi

if [ -n "$TERMINAL" ] && command -v "$TERMINAL" &>/dev/null; then
  "$TERMINAL" -e bash -c "$CLAUDE_CMD"
elif command -v gnome-terminal &>/dev/null; then
  gnome-terminal -- bash -c "$CLAUDE_CMD; exec bash"
elif command -v konsole &>/dev/null; then
  konsole -e bash -c "$CLAUDE_CMD"
elif command -v xterm &>/dev/null; then
  xterm -e bash -c "$CLAUDE_CMD"
else
  bash -c "$CLAUDE_CMD"
fi
LHEOF
  chmod +x "$HANDLER_SCRIPT"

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

  xdg-mime default riff-handler.desktop x-scheme-handler/riff
  update-desktop-database "$HOME/.local/share/applications/" 2>/dev/null || true

  echo "  riff:// URL handler installed (Linux)"

# --- Windows ---
elif [[ "$OSTYPE" == "msys"* ]] || [[ "$OSTYPE" == "cygwin"* ]]; then
  HANDLER_SCRIPT="$RIFF_DIR/riff-handler.cmd"
  WIN_HANDLER=$(cygpath -w "$HANDLER_SCRIPT" 2>/dev/null || echo "$HANDLER_SCRIPT")

  cat > "$HANDLER_SCRIPT" << 'WHEOF'
@echo off
setlocal enabledelayedexpansion
set "URL=%~1"
if "%URL%"=="" (echo No URL provided. & exit /b 1)
set "URL_PATH=%URL:riff://=%"
set "QUERY_STRING="
for /f "tokens=1,2 delims=?" %%a in ("%URL_PATH%") do (
  set "URL_NO_QUERY=%%a"
  set "QUERY_STRING=%%b"
)
for /f "tokens=1,* delims=/" %%a in ("%URL_NO_QUERY%") do (
  set "SC_HOST=%%a"
  set "SPEC_ID=%%b"
)
set "DISC_ID="
if defined QUERY_STRING (
  for /f "tokens=1,2 delims==" %%a in ("%QUERY_STRING%") do (
    if "%%a"=="d" (for /f "tokens=1 delims=&" %%x in ("%%b") do set "DISC_ID=%%x")
  )
)
set "WORK_DIR="
set "DIRS_FILE=%USERPROFILE%\.riff\spec-dirs.json"
if exist "%DIRS_FILE%" (
  for /f "usebackq delims=" %%d in (`python3 -c "import json; d=json.load(open(r'%DIRS_FILE%')); print(d.get('%SPEC_ID%',''))" 2^>nul`) do set "WORK_DIR=%%d"
)
if "%WORK_DIR%"=="" (set /p "WORK_DIR=Enter project directory path: ")
if not exist "%WORK_DIR%" (echo Directory not found: %WORK_DIR% & pause & exit /b 1)
cd /d "%WORK_DIR%"
if defined DISC_ID (
  set "SPEC_CMD=/spec https://%SC_HOST%/#/spec/%SPEC_ID%/discussions/%DISC_ID%"
) else (
  set "SPEC_CMD=/spec https://%SC_HOST%/#/spec/%SPEC_ID%"
)
where wt >nul 2>nul
if %ERRORLEVEL%==0 (
  wt new-tab -d "%WORK_DIR%" cmd /k claude "!SPEC_CMD!"
) else (
  start cmd /k "cd /d "%WORK_DIR%" && claude "!SPEC_CMD!""
)
WHEOF

  reg add "HKCU\\Software\\Classes\\riff" /ve /d "URL:Riff Protocol" /f
  reg add "HKCU\\Software\\Classes\\riff" /v "URL Protocol" /d "" /f
  reg add "HKCU\\Software\\Classes\\riff\\shell\\open\\command" /ve /d "\"$WIN_HANDLER\" \"%1\"" /f

  echo "  riff:// URL handler installed (Windows)"
fi
