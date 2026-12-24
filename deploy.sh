#!/bin/bash
# Build Canvi from this checkout and install it on several machines at once.
# One machine needs only install.sh; this is for keeping a fleet on one build.
#
#   ./deploy.sh              every machine
#   ./deploy.sh NAME...      the machines named
#
# The machines are yours, so they are listed outside the repository, in
# ~/.config/canvi/fleet (or the file $CANVI_FLEET names). It is a shell file:
#
#   server=host                          # the machine that hosts the canvas
#   machines="host here other"           # every machine, the host first
#   host()  { ssh -T host "$1"; }        # one function per machine: run a command there
#   here()  { bash -c "$1"; }
#   other() { ssh -T me@other "$1"; }
set -euo pipefail
cd "$(dirname "$0")"
. "${CANVI_FLEET:-$HOME/.config/canvi/fleet}"
B=$(mktemp -d)
trap 'rm -rf "$B"' EXIT
# Build each requested platform once. A complete release can be staged
# instead, so a Linux coordinator does not need a macOS SDK.
prepare() {
  local triple
  if [ -n "${CANVI_BIN_DIR:-}" ]; then
    cp "$CANVI_BIN_DIR/canvi-$1" "$B/$1"
    return
  fi
  case "$1" in
    linux-amd64) triple=x86_64-unknown-linux-gnu ;;
    linux-arm64) triple=aarch64-unknown-linux-gnu ;;
    darwin-arm64) triple=aarch64-apple-darwin ;;
    *) return 1 ;;
  esac
  (cd canvi && cargo build --release --locked --target "$triple" --target-dir target &&
    cp "target/$triple/release/canvi" "$B/$1")
}

install() { # machine
  echo "== $1"
  case "$($1 'uname -sm' < /dev/null)" in
    'Linux x86_64') b=linux-amd64 ;; 'Linux aarch64') b=linux-arm64 ;; 'Darwin arm64') b=darwin-arm64 ;;
    *) echo "FAIL cannot reach $1, or do not know its kind"; return 1 ;;
  esac
  [ -s "$B/$b" ] || prepare "$b" || return 1
  test -s "$B/$b" || return 1
  $1 'mkdir -p ~/.local/bin && cat > ~/.local/bin/canvi.new' < "$B/$b" || return 1
  if [ "$1" = "$server" ]; then
    $1 'bash -s -- server' < install.sh
  else # the address is the host's to give
    $1 "bash -s -- $($server 'cat ~/.config/canvi/url' < /dev/null)" < install.sh
  fi
}
failed=0
for m in ${@:-$machines}; do install "$m" || { echo "FAIL $m"; failed=1; }; done
exit "$failed"
