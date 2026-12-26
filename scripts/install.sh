#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "==> Checking system dependencies (Arch Linux)..."
MISSING=()
for bin in cargo node npm tmux wayvnc wl-copy pactl pw-cat pw-link tailscale; do
  command -v "$bin" >/dev/null 2>&1 || MISSING+=("$bin")
done
if (( ${#MISSING[@]} > 0 )); then
  echo "Missing tools: ${MISSING[*]}"
  echo "Install on Arch Linux:"
  echo "  sudo pacman -S --needed rust nodejs npm tmux wayvnc wl-clipboard pipewire-pulse wireplumber tailscale"
  exit 1
fi

echo "==> Building mobile PWA (web/dist)..."
(cd "$ROOT_DIR/web" && npm ci && npm run build)

echo "==> Building Kuroko Rust release binary..."
(cd "$ROOT_DIR" && cargo build --release)

echo "==> Installing binary to ~/.local/bin/kuroko..."
install -Dm755 "$ROOT_DIR/target/release/kuroko" "$HOME/.local/bin/kuroko"

echo "==> Installing systemd --user service..."
install -Dm644 "$ROOT_DIR/systemd/kuroko.service" "$HOME/.config/systemd/user/kuroko.service"
systemctl --user daemon-reload
systemctl --user enable --now kuroko.service

echo ""
echo "Kuroko is now running!"
"$HOME/.local/bin/kuroko" --info
echo ""
echo "Next steps:"
echo "  1. sudo tailscale up"
echo "  2. sudo tailscale serve --bg 8787   # Enables private HTTPS for phone mic & PWA"
