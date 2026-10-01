#!/usr/bin/env bash
# Pull the decision model and keep it loaded, so a decision never waits on a cold load.
# Usage: scripts/setup-ollama.sh [model]   (default: nimble)
set -euo pipefail
MODEL="${1:-nimble}"
HOST="${OLLAMA_HOST_URL:-http://127.0.0.1:11434}"

command -v ollama >/dev/null || { echo "Ollama isn't installed. Get 0.35+ from https://ollama.com/download" >&2; exit 1; }
ver="$(curl -fsS -m 3 "$HOST/api/version" | sed -E 's/.*"version":"([^"]+)".*/\1/')" || { echo "Ollama isn't running at $HOST. Open the Ollama app first." >&2; exit 1; }
major="${ver%%.*}"; minor="$(echo "$ver" | cut -d. -f2)"
if [ "$major" -eq 0 ] && [ "$minor" -lt 35 ]; then echo "Ollama $ver is too old; decision models need 0.35+." >&2; exit 1; fi

ollama pull "$MODEL"

if [ "$(uname)" = "Darwin" ]; then
  PLIST="$HOME/Library/LaunchAgents/dev.pineapples.ollama-keepwarm.plist"
  cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.pineapples.ollama-keepwarm</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>curl -s -m 60 $HOST/api/generate -d '{"model":"$MODEL","keep_alive":-1}' >/dev/null 2>&amp;1</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>300</integer>
</dict>
</plist>
PL
  launchctl bootout "gui/$(id -u)/dev.pineapples.ollama-keepwarm" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  echo "Keep-warm LaunchAgent installed: $MODEL stays loaded."
else
  echo "Keep the model loaded yourself, e.g. OLLAMA_KEEP_ALIVE=-1 in Ollama's environment."
fi
curl -s -m 60 "$HOST/api/generate" -d "{\"model\":\"$MODEL\",\"keep_alive\":-1}" >/dev/null
echo "Ready: Ollama $ver, model $MODEL."
