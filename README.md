# Kuroko

**An invisible stagehand for your Arch Linux + Hyprland desktop.**

In Japanese Kabuki theater, a *kuroko* (黒子) is a stagehand dressed entirely in black who quietly moves props and guides the scene while remaining out of sight. **Kuroko** turns your phone (iPhone or Android) into a fast, lightweight remote controller for your Linux laptop over Tailscale—without storing a single project file on your phone.

Open it from anywhere on cellular or Wi-Fi and you land straight on your live Hyprland desktop with a precision virtual trackpad, pinch-to-zoom, direct keyboard/paste injection, live workspace switching, a virtual PipeWire microphone streamed straight from your phone into desktop voice apps (such as `agy`), and an auto-syncing `tmux` terminal tab.

---

## Architecture

```mermaid
flowchart LR
    Phone["Phone PWA\n(iOS Safari / Android Chrome)\nnoVNC · xterm.js · WebAudio PCM"]
    TS["Tailscale WireGuard Mesh\n+ Tailscale Serve HTTPS"]
    Bin["kuroko (Single Rust Binary)\nAxum 0.8 · Tokio · rust-embed\n~7 MB RAM idle"]
    VNC["wayvnc\n(On-Demand Wayland RFB)"]
    Hypr["Hyprland IPC\n(hyprctl + wl-copy)"]
    PW["PipeWire Virtual Mic\n(Audio/Source/Virtual + pw-link)"]
    Tmux["PTY + tmux\n(portable-pty)"]

    Phone <-->|"HTTPS + WSS\n(PIN + HMAC Cookie)"| TS
    TS <-->|"127.0.0.1:8787"| Bin
    Bin <-->|"WS ↔ TCP RFB"| VNC
    Bin -->|"Workspaces / Binds / Paste"| Hypr
    Bin -->|"16 kHz s16le PCM"| PW
    Bin <-->|"Async PTY Bridge"| Tmux
```

Everything compiles into **one static-asset-embedded Rust binary** (`rust-embed` bundles `web/dist` directly into the executable). No Docker, no Node runtime in production, no cloud relay, and zero project storage on your phone.

---

## Languages & Tech Stack

| Layer | Language / Technology | Role in Kuroko |
| :--- | :--- | :--- |
| **Backend Server** | **Rust** (Edition 2024) | Single-binary HTTP/WebSocket daemon (`axum 0.8`, `tokio`, `rust-embed`, `tower-http`, `portable-pty`, `sysinfo`) |
| **Security & Auth** | **Rust** (`hmac`, `sha2`, `subtle`, `rand`) | Constant-time PIN check, 5-attempt lockout rate limiter, 30-day HMAC-SHA256 `HttpOnly` session cookies |
| **Mobile PWA** | **TypeScript 5.8** (Strict ESM, bundled by **Vite 6**) | Screen-first touch controller, virtual trackpad/pinch gesture engine, WebAudio PCM downsampler, voice command parser |
| **Desktop Stream** | **noVNC** + **SafeH264Decoder** + **wayvnc (`--gpu`)** | Zero-copy DMA-BUF + VA-API hardware H.264 video stream up to 60 FPS (auto-fallback to Tight JPEG) + `zwp-virtual-keyboard` key injection |
| **Web Terminal** | **xterm.js 5.5** + **tmux** | Bidirectional PTY WebSocket bridge with `FitAddon`, clickable links, and transparent laptop↔phone `tmux` sync |
| **Styling & Mobile UX** | **CSS3** (Custom Properties, `dvh`, `env(safe-area-inset-*)`) | Dark zero-clutter layout, iOS Safari keyboard `visualViewport` adaptation, CSS `force-landscape` lock, double-tap zoom guard |
| **Desktop & Audio** | **Hyprland** (`hyprctl`), **wl-clipboard** (`wl-copy`), **PipeWire** (`pactl`, `pw-cat`, `pw-link`) | Live workspace switcher, dynamic `hyprctl binds -j` keybind execution, isolated `Audio/Source/Virtual` mic sink |
| **Networking** | **Tailscale** + **Tailscale Serve** | Encrypted WireGuard P2P mesh across any network + automatic private HTTPS cert for WebAudio & Web Speech API |
| **Ops & Automation** | **Bash**, **Zsh**, **systemd (`--user`)** | Installer script (`scripts/install.sh`), optional `agy` `tmux` sync hook (`scripts/zsh-agy-sync.zsh`), auto-restart daemon |

---

## Core Features

### 1. Screen-First Live Desktop, GPU H.264 Streaming & Virtual Trackpad
- Opens immediately into your live Hyprland desktop (`Screen` tab) and launches `wayvnc --gpu` on demand (terminates it when you leave the tab so idle overhead stays near zero).
- **Hardware H.264 Streaming + Stream Quality Presets**: Streams via zero-copy DMA-BUF + GPU VA-API `open-h264` decoded natively by WebCodecs on iPhone/Android (hardened by `SafeH264Decoder` against iOS Safari deadlocks & decoder-slot leaks). Switch live inside **`WS ▾`** between **`Hemat`** (~1.3 Mbps · 30fps), **`Smooth`** (~2.5 Mbps · 60fps default), **`Tajam`** (~7.8 Mbps · 60fps), or **`JPEG`** compatibility mode.
- **Virtual Trackpad + Pinch-Zoom** instead of clumsy raw touch coordinates:

| Gesture | Action |
| :--- | :--- |
| **1-finger glide** | Relative mouse cursor movement (auto-rotates axes in `force-landscape` mode) |
| **1-finger tap** | Left click at current cursor position |
| **Double-tap & hold** | Left-button click-and-drag |
| **2-finger tap** | Right click |
| **2-finger vertical slide** | Smooth kinetic scroll up / down with inertia (axis-locked separately from pinch) |
| **Left-edge scroll rail** | Slim 1-thumb vertical glide strip with gentle inertia for effortless single-hand scrolling |
| **2-finger pinch** | Smooth zoom (`1.0×` – `3.2×`) + pan |
| **`🔍` Camera HUD** | Hidden-by-default floating toolbar: step zoom (`−` / `+` / `1.0× ↺`), 1-tap **Snap Left / Right** (`◧` / `◨`) for split windows, **1-finger Pan mode** toggle, and a **60fps mini analog thumbstick** (orientation-aware in `force-landscape`) |
| **`▲` / `▼` buttons** | Tap for single step or press-and-hold for smooth accelerating scroll |

- **Dual Independent Display (`Mirror` ↔ `Dual`)**: Tap **`WS N ▾`** in the topbar to switch between mirroring your laptop (`eDP-1`) and spawning an isolated Hyprland headless virtual display (`kuroko-phone`) via `wayvnc -o kuroko-phone`:
  - Keep your laptop on one workspace (e.g. WS 2) while viewing and controlling a completely different workspace (e.g. WS 1) on your phone simultaneously.
  - Switch resolutions on the fly: **`HD 720p` (`1280×720`)**, **`Laptop` (native `1366×768`)**, or **`Portrait` (`540×960`)**.
  - 1-tap actions: **Swap Screens (`⇄`)**, **Send Window to Laptop (`←`)**, and **Pull Window from Laptop (`→`)**. Automatically removes the virtual output on Mirror switch or shutdown.

### 2. Phone Microphone → PipeWire Virtual Mic (`🎙`)
- Tap the mic button on the Screen dock to stream your phone's microphone over encrypted WSS as 16 kHz mono signed-16-bit PCM directly into an isolated PipeWire `Audio/Source/Virtual` node (`kuroko_mic`).
- Links `pw-cat` (`node.autoconnect=false`) explicitly to `kuroko_mic` via `pw-link`, switches the laptop's default input source temporarily, and triggers your focused coding agent's voice hotkey (`F5` by default, or custom `voice_trigger_cmd`).
- Automatically restores the laptop's original hardware microphone and unloads the virtual node the moment you stop talking or disconnect.
- Includes synchronous `AudioContext` creation/resume inside the tap handler so iOS Safari never suspends the audio stream into silence.

### 3. Direct Screen Typing, Real Wayland Enter & Hideable Shortcuts (`⌘`)
- Type into the compact Screen prompt bar and hit **Send** to inject text via `wl-copy` + `hyprctl dispatch sendshortcut` (`Ctrl+Shift+V` for terminal classes like `kitty`/`alacritty`/`foot`/`wezterm`/`ghostty`, `Ctrl+V` for GUI apps) followed by a real Wayland `Enter` keystroke via `wayvnc`'s virtual keyboard.
- When the input box is empty, the Send button turns into **`↵`** so you can press real `Enter` with one tap.
- Toggle **`⌘`** to reveal or hide the shortcut rail:
  - Fast editing & navigation: `⌫` (hold-to-repeat Backspace), `Alt+⌫` (hold-to-repeat word delete), `Clr` (clears current prompt: `Ctrl+E` + `Ctrl+U` in terminal, `Ctrl+A` + `BackSpace` in GUI), `←` `↑` `↓` `→` (hold-to-repeat arrows), `^Z` (Undo), `^⇧Z` (Redo).
  - Window, tab & agent actions: `Sup+Q` (close window), `^W` (close tab), `^T` (new tab), `Sup+⇧` (move active window to workspace `1–10`, `+`, `‹`, `›`), `Sup+T`, `Sup+A`, `Ctrl+Alt`, `ESC`, `^C`, `Sup+F`, `Alt+Tab`.
- Dedicated **Full Laptop Keyboard (`⌨`)** (hidden by default): ANSI laptop keyboard with dedicated hardware **`🔇 🔉 🔊 ☀− ☀+ ⏯`** controls right next to `Esc`, sticky one-shot modifiers (`Ctrl`, `Shift`, `Alt`, `Super`), `CapsLock`, scrollable `F1–F12` + `Home`/`End`/`PgUp`/`PgDn`/`Ins`/`PrtSc`, full symbols, and an inverted-T arrow cluster.
- Live Hyprland workspace strip (`‹ 1 2 3 + ›`) synced directly from `hyprctl workspaces -j`.

### 4. Zero-Video Wireless `Remote` Tab (Touchpad 1–4F · Big Keyboard · Media · VN)
- Designed for controlling your laptop from nearby (couch / watching video / desk) without streaming video: automatically stops `wayvnc` (**0% GPU/video overhead, <10 ms latency**) and drives Hyprland natively via `zwlr_virtual_pointer_v1` + `zwp_virtual_keyboard_v1` over binary `/ws/remote`.
- **3 Focus Modes** in 1 tap:
  - **Full Touchpad**: Adaptive-acceleration 1-finger cursor/tap/drag, 2-finger right-click / smooth 2D finger scroll with inertia / pinch zoom, 3-finger middle-click / workspace swipe / app launcher / fullscreen, and 4-finger live window move (`Super+Drag`) or Play/Pause tap, plus a tactile `Klik Kiri | Klik Kanan` bar.
  - **Full Big Laptop Keyboard (`⌨`)**: Expands the ANSI keyboard to fill the entire viewport with tall, readable keys in both Portrait and Landscape, keeping a **`🎙 VN`** mic pill and hardware volume/brightness/media keys right at the top.
  - **Media & System Panel (`🎛`)**: Live Now Playing card (`playerctl`), `⏮ −10s ⏯ +10s ⏭`, interactive **Volume** & **Brightness** sliders (`wpctl` / `brightnessctl`), plus 1-tap `Fullscreen`, `Fake Fullscreen`, `Display Off/On` (`dpms`), and `Lock`.
- Includes full workspace strip, `⌘` shortcut drawer, `Sup+⇧` move-window picker, and **`🎙 Mic`** PipeWire VN dock.

### 5. Auto-Syncing `tmux` Terminal Tab (`Term`)
- Full `xterm.js` terminal attached to `tmux` sessions via an async `portable-pty` bridge.
- Optional Zsh wrapper ([`scripts/zsh-agy-sync.zsh`](scripts/zsh-agy-sync.zsh)) transparently runs interactive `agy` sessions inside bar-free `tmux` sessions so work started on your laptop's `kitty` window is instantly mirrored on your phone—and vice versa.
- Includes a Web Speech API voice command parser (`web/src/voice.ts`) supporting Indonesian and English commands (e.g., *"buka remote"*, *"geser kanan"*, *"layar 2"*, *"pindah ke screen"*, *"mode landscape"*, *"buka terminal baru"*, *"kirim git status"*).

### 6. Mobile-First Polish (iPhone & Android)
- **Landscape Lock (`⤢`)**: Uses Fullscreen + `screen.orientation.lock('landscape')` on Android and a CSS `90°` rotated layout fallback (`body.force-landscape`) on iOS Safari, keeping landscape locked even when the keyboard opens.
- **iOS Safari Keyboard Fixes**: Eliminates stuck `visualViewport.offsetTop` black bars, half-height viewport lockups after keyboard dismissal, auto-zoom on input focus (`font-size: 16px`), and accidental double-tap zooming when tapping `⌫` rapidly (`touch-action: manipulation` + `gesturestart`/`dblclick` guards).

---

## Resource Footprint

Measured live on Arch Linux (`x86_64`) with Hyprland + PipeWire:

| Component | Idle RAM (RSS) | Idle CPU | Notes |
| :--- | :---: | :---: | :--- |
| **`kuroko`** | ~7 MB | 0.0% | Single stripped Rust release binary |
| **`wayvnc`** | 0 MB | 0.0% | Only spawned while Screen tab is open |
| **`tailscaled`** | ~44 MB | ~0.0% | WireGuard mesh daemon |

---

## Quick Start (Arch Linux + Hyprland)

### 1. Install Dependencies

```bash
sudo pacman -S --needed rust nodejs npm tmux wayvnc wl-clipboard pipewire-pulse wireplumber tailscale
```

### 2. Clone, Build & Install as a `systemd --user` Service

```bash
git clone https://github.com/Faiz-abdurrachman/kuroko.git
cd kuroko
./scripts/install.sh
```

`install.sh` builds the Vite TypeScript bundle (`web/dist`), compiles the optimized Rust release binary (`~/.local/bin/kuroko`), installs [`systemd/kuroko.service`](systemd/kuroko.service), enables it, and prints your generated PIN and URLs.

### 3. Connect Tailscale & Enable Private HTTPS

HTTPS is required by iOS Safari and Android Chrome for microphone access (`getUserMedia` / Web Speech API). Tailscale Serve gives your laptop a private TLS certificate valid only inside your tailnet:

```bash
sudo systemctl enable --now tailscaled
sudo tailscale up
sudo tailscale serve --bg 8787
```

Install the Tailscale app on your phone using the same account, then open `https://<your-laptop>.<tailnet>.ts.net` and unlock with your PIN.

### 4. Keep Laptop Awake with Lid Closed (Optional)

If you leave your laptop plugged in at home while controlling it remotely:

```bash
sudo loginctl enable-linger "$USER"
sudo mkdir -p /etc/systemd/logind.conf.d
sudo tee /etc/systemd/logind.conf.d/99-kuroko.conf >/dev/null <<'EOF'
[Login]
HandleLidSwitchExternalPower=ignore
HandleLidSwitchDocked=ignore
IdleAction=ignore
EOF
```

### 5. Mirror Laptop `agy` Sessions in `Term` Tab (Optional)

Source [`scripts/zsh-agy-sync.zsh`](scripts/zsh-agy-sync.zsh) in your `~/.zshrc`:

```zsh
source /path/to/kuroko/scripts/zsh-agy-sync.zsh
```

---

## Configuration & CLI

Kuroko stores its config at `~/.config/kuroko/config.toml` with strict `0600` (owner-only) permissions:

```toml
bind_addr = "0.0.0.0"
port = 8787
pin = "123456"             # Auto-generated 6-digit PIN on first boot (customizable)
hmac_secret = "..."        # Auto-generated 256-bit base64url secret
root_dir = "/home/you"
vnc_port = 5900

# Optional Telegram alerts for `kuroko notify`
# telegram_bot_token = "123456:ABC..."
# telegram_chat_id = "987654321"

# Optional custom script triggered when phone virtual mic starts/stops
# (defaults to ~/.local/bin/hypr-agy-voice.sh if present, else sends F5 to active window)
# voice_trigger_cmd = "/home/you/.local/bin/hypr-agy-voice.sh"
```

### CLI Commands

```bash
kuroko --info               # Show config path, PIN, local URL, Tailscale IP & MagicDNS URL
kuroko --print-pin          # Print current PIN
kuroko notify "Build done"  # Send a Telegram notification (if configured)
```

---

## Project Layout

```text
kuroko/
├── Cargo.toml                  # Rust crate manifest (edition 2024, LTO + strip release profile)
├── src/
│   ├── main.rs                 # CLI flags, Axum server bootstrap, graceful SIGINT/SIGTERM cleanup
│   ├── config.rs               # 0600 TOML config loader, secret/PIN generator, home-scoped path guard
│   ├── auth.rs                 # Constant-time PIN check, rate limiter, HMAC-SHA256 session cookies
│   ├── env_detect.rs           # Dynamic /run/user/<uid> Wayland/Hyprland & Tailscale discovery
│   ├── error.rs                # Unified JSON HTTP error mapping
│   ├── state.rs                # Shared AppState, wayvnc child handle, port bridges, cancellation token
│   └── routes/
│       ├── mod.rs              # Axum router, auth middleware layer, rust-embed static asset fallback
│       ├── auth.rs             # /api/me, /api/login, /api/logout
│       ├── hypr.rs             # Hyprland workspaces, live bind resolver, clipboard paste, key chords
│       ├── mic.rs              # /ws/mic -> PipeWire Audio/Source/Virtual + pw-cat + pw-link
│       ├── vnc.rs              # On-demand wayvnc process manager + /ws/vnc RFB TCP bridge
│       ├── terminal.rs         # /api/tmux + /ws/term async portable-pty bridge
│       ├── files.rs            # Home-scoped file browser & git status/diff endpoints
│       ├── ports.rs            # Listening port scanner, Tailscale TCP bridge & reverse proxy
│       ├── system.rs           # CPU/RAM/disk/battery/Tailscale telemetry & DPMS/lock controls
│       └── notify.rs           # Telegram Bot API configuration & notification sender
├── web/
│   ├── index.html              # PWA metadata + interactive-widget=resizes-content
│   ├── public/                 # manifest.json + monochrome SVG app icon
│   └── src/
│       ├── main.ts             # Screen-first shell, iOS visualViewport sync, landscape lock
│       ├── screen.ts           # noVNC host, virtual trackpad, pinch-zoom, shortcut rail, ws strip
│       ├── mic_stream.ts       # WebAudio PCM downsampler (16 kHz s16le) + iOS Safari AudioContext fix
│       ├── voice.ts            # Web Speech API listener + ID/EN intent parser
│       ├── terminal.ts         # xterm.js panel, tmux session switcher, quick keys
│       ├── api.ts              # Fetch/WS helpers & toast notifications
│       └── styles.css          # Dark minimal mobile layout, force-landscape & kbd-open rules
├── systemd/kuroko.service      # Portable systemd --user unit
├── scripts/
│   ├── install.sh              # One-command Arch Linux build & systemd installer
│   └── zsh-agy-sync.zsh        # Transparent kitty <-> phone tmux mirroring for `agy`
└── docs/
    ├── ARCHITECTURE.md         # Deep engineering notes & solved edge cases
    └── API.md                  # Full REST & WebSocket API reference
```

---

## Deep-Dive Documentation

- [**Architecture & Engineering Notes (`docs/ARCHITECTURE.md`)**](docs/ARCHITECTURE.md) — PipeWire virtual mic graph, iOS Safari fixes, Wayland key injection, `wayvnc` bridge, and security boundaries.
- [**REST & WebSocket API Reference (`docs/API.md`)**](docs/API.md) — Every endpoint, WebSocket protocol, query parameter, and JSON schema.

---

## License

MIT — see [LICENSE](LICENSE).
