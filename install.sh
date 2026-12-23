#!/bin/bash
# Install Canvi on this machine, or update it. Safe to run again.
#
#   install.sh server    this machine hosts the canvas for the tailnet
#   install.sh URL       this machine uses the canvas at URL (`server` prints it)
#   install.sh           update, keeping the role and address this machine has
#
# It puts the command in ~/.local/bin, the two skills in every agent harness it
# finds, and one rule in each harness's instructions so agents use Canvi as the
# canvas. Where the T3 command is present it runs `canvi node` as a user
# service, which hands "Send to agent" comments to T3 threads; on the host it
# runs `canvi serve` and puts it behind `tailscale serve`, for the tailnet only.
#
# The command comes from the latest release, unless a build was put at
# ~/.local/bin/canvi.new first. CANVI_PORT changes the host's port from 8443.
set -eu
REPO=Students-of-Local/canvi
ROLE=${1:-}
bin=~/.local/bin/canvi
if [ -z "$ROLE" ]; then
  if [ -f ~/.config/systemd/user/canvi.service ]; then ROLE=server; else ROLE=$(cat ~/.config/canvi/url 2>/dev/null || true); fi
fi
if [ -z "$ROLE" ]; then
  echo "usage: install.sh server | install.sh https://HOST.TAILNET.ts.net:8443" >&2
  exit 2
fi

mkdir -p ~/.local/bin ~/.config/canvi
candidate="$bin.new"
if [ ! -f "$candidate" ]; then
  case "$(uname -sm)" in
    'Linux x86_64') t=linux-amd64 ;; 'Linux aarch64') t=linux-arm64 ;; 'Darwin arm64') t=darwin-arm64 ;;
    *) echo "no build for $(uname -sm); build one with: cd canvi && cargo build --release --locked && cp target/release/canvi ~/.local/bin/canvi.new" >&2; exit 1 ;;
  esac
  # A partial download must never become the next staged binary.
  scratch=$(mktemp -d "$HOME/.local/bin/canvi-download.XXXXXXXX")
  trap 'rm -rf "$scratch"' EXIT
  curl -q -fsSL --proto '=https' --proto-redir '=https' -o "$scratch/canvi-$t" \
    "https://github.com/$REPO/releases/latest/download/canvi-$t"
  candidate="$scratch/canvi-$t"
  test -s "$candidate"
fi
chmod 755 "$candidate"
mv "$candidate" "$bin"

if [ "$ROLE" = server ]; then
  command -v systemctl >/dev/null || { echo "the host needs Linux with systemd; elsewhere run: canvi serve --url URL, behind tailscale serve" >&2; exit 1; }
  # The machine's own name on the tailnet, which Tailscale has a certificate for.
  name=$(tailscale status --self --peers=false --json | sed -n 's/.*"DNSName": *"\([^"]*[^."]\)\.\{0,1\}".*/\1/p' | head -1)
  [ -n "$name" ] || { echo "Tailscale gave no name for this machine: turn on MagicDNS and HTTPS certificates in the admin console" >&2; exit 1; }
  URL=${CANVI_URL:-https://$name:${CANVI_PORT:-8443}}
else
  URL=$ROLE
fi
echo "$URL" > ~/.config/canvi/url

# The skills. ~/.agents/skills is the folder most harnesses read (Codex, Gemini,
# Cursor, opencode, Amp, Kimi, Qwen, Crush); the others listed keep their own.
mkdir -p ~/.agents
for d in ~/.agents ~/.claude ~/.codex ~/.pi/agent ~/.hermes ~/.factory; do
  [ -d "$d" ] || continue
  mkdir -p "$d/skills/canvi" "$d/skills/canvi-deploy"
  $bin skill > "$d/skills/canvi/SKILL.md"
  $bin skill deploy > "$d/skills/canvi-deploy/SKILL.md"
done

# The rule, in the instructions each harness reads at the start of every
# session. It is kept between two marks, so a later run replaces it in place.
IFS= read -r -d '' rule <<'RULE' || true
<!-- canvi:begin -->
## The canvas is Canvi

Canvi is the canvas on this tailnet. Whenever something should be shown,
shared or published as a page (a report, dashboard, prototype, deck, document,
sheet, whiteboard or design), publish it with the `canvi` command and give the
person the link. Do not publish to claude.ai Artifacts, Claude Docs or any
other hosted canvas unless the person names that service. The `canvi` skill
says how; `canvi skill` prints it.
<!-- canvi:end -->
RULE
for f in ~/.claude/CLAUDE.md ~/.codex/AGENTS.md ~/.pi/agent/AGENTS.md ~/.config/opencode/AGENTS.md ~/.gemini/GEMINI.md ~/.factory/AGENTS.md ~/.qwen/QWEN.md ~/.hermes/SOUL.md; do
  [ -d "${f%/*}" ] || continue
  case $f in */SOUL.md) [ -f "$f" ] || continue ;; esac # Hermes: never start a persona file
  : > "$f.canvi"
  if [ -f "$f" ]; then
    awk '/<!-- canvi:begin -->/{s=1} !s{if($0=="")b++;else{for(;b>0;b--)print "";print}} /<!-- canvi:end -->/{s=0}' "$f" > "$f.canvi"
  fi
  if [ -s "$f.canvi" ]; then echo >> "$f.canvi"; fi
  printf %s "$rule" >> "$f.canvi"
  cat "$f.canvi" > "$f" # not mv: the file may be a link into a synced folder
  rm "$f.canvi"
done

unit() { # name, description, command
  printf '[Unit]\nDescription=%s\nAfter=network-online.target\n\n[Service]\nExecStart=%%h/.local/bin/canvi %s\nRestart=always\nRestartSec=3\nUMask=0077\nNoNewPrivileges=yes\n\n[Install]\nWantedBy=default.target\n' "$2" "$3" > ~/.config/systemd/user/$1.service
}
units=
if command -v systemctl >/dev/null; then
  mkdir -p ~/.config/systemd/user
  if $bin doctor 2>/dev/null | grep -q '^ok *t3 command'; then
    units=canvi-node
    unit canvi-node "Canvi: deliver comments and machine chats to T3 on this machine" node
  fi
  if [ "$ROLE" = server ]; then
    units="canvi $units"
    unit canvi "Canvi: the tailnet canvas" "serve --url $URL"
    # serve, never funnel: the canvas answers on the tailnet and nowhere else
    port=${URL##*:}
    tailscale serve status 2>/dev/null | grep -q "${URL#https://}" || tailscale serve --bg --https="$port" http://127.0.0.1:7070
  fi
fi
if [ -n "$units" ]; then
  systemctl --user daemon-reload
  systemctl --user enable --quiet $units
  systemctl --user restart $units
  sleep 2
fi
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "note: add ~/.local/bin to PATH" ;; esac
$bin doctor
if [ "$ROLE" = server ]; then echo "Canvi is at $URL. On each other machine: install.sh $URL"; fi
