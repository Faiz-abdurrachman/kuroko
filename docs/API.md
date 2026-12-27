# Kuroko API Reference

All routes except `/api/me`, `/api/login`, `/api/logout`, and static frontend assets require authentication via either:

- Cookie: `kuroko_session=<token>` (set automatically by `POST /api/login`, `HttpOnly`, 30-day TTL)
- Header: `Authorization: Bearer <pin_or_session_token>`

Error responses return JSON in the format:

```json
{ "error": "human-readable message" }
```

---

## Authentication

### `GET /api/me`
Check authentication status and host identity.

- **Auth**: Public
- **Response**:
  ```json
  { "authenticated": true, "hostname": "arch-laptop" }
  ```

### `POST /api/login`
Verify PIN (constant-time comparison, 5-attempt / 60 s rate limit) and issue a 30-day HMAC-SHA256 `kuroko_session` cookie.

- **Auth**: Public
- **Body**:
  ```json
  { "pin": "123456" }
  ```
- **Response**: `{ "ok": true }` + `Set-Cookie: kuroko_session=...; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`

### `POST /api/logout`
Expire the `kuroko_session` cookie (`Max-Age=0`).

- **Auth**: Public
- **Response**: `{ "ok": true }`

---

## Hyprland Desktop Control

### `GET /api/hypr/state`
Return the currently active workspace, active window title, and all non-empty workspaces.

- **Response**:
  ```json
  {
    "active_id": 2,
    "active_title": "agy (agy-kuroko)",
    "workspaces": [
      { "id": 1, "name": "1", "windows": 1, "last_title": "Firefox" },
      { "id": 2, "name": "2", "windows": 2, "last_title": "agy (agy-kuroko)" }
    ]
  }
  ```

### `POST /api/hypr/action`
Execute a Hyprland workspace, window, shortcut, clipboard-paste, or live-bind action.

- **Body**:
  ```json
  { "action": "ws_goto", "arg": "2" }
  ```
- **Supported `action` values**:
  - **Workspaces**: `ws_next`, `ws_prev`, `ws_empty`, `ws_goto` (`arg`: `1..10`), `move_ws_next`, `move_ws_prev`, `move_ws_goto` (`arg`: `1..10`), `move_ws_empty`
  - **Dual Independent Display**: `swap_screens` (swap laptop & phone workspaces), `push_to_laptop` (move focused phone window to laptop's active workspace), `pull_from_laptop` (pull laptop's focused window to phone's workspace)
  - **Window Focus & Management**: `focus_left`, `focus_right`, `focus_up`, `focus_down`, `cycle_window`, `fullscreen`, `toggle_floating`, `scratchpad`, `close_window`
  - **App Launchers (resolved dynamically via `hyprctl binds -j`)**: `open_terminal`, `open_browser`, `open_editor`, `open_files`, `app_launcher`, `show_tmux` (`arg`: tmux session name)
  - **Audio & Lock**: `vol_up`, `vol_down`, `vol_mute`, `lock`, `agy_voice`
  - **Text & Key Chords**:
    - `type_text` (`arg`: text copied via `wl-copy` and pasted with `Ctrl+Shift+V` in terminals or `Ctrl+V` in GUI apps)
    - `send_key` (`arg`: `Return`, `Escape`, `BackSpace`, `Tab`, `Up`, `Down`, `Left`, `Right`, `Prior`, `Next`, `ctrl_c`, `ctrl_z`, `ctrl_shift_z`, `ctrl_t` [terminal-aware `Ctrl+Shift+T` / `Ctrl+T`], `ctrl_w` [terminal-aware `Ctrl+Shift+W` / `Ctrl+W`], `alt_backspace`, `clear_prompt`)
  - **Fuzzy Live-Bind Search**: `match_bind` (`arg`: voice query matched against live `hyprctl binds -j` descriptions)
- **Response**:
  ```json
  {
    "ok": true,
    "label": "HP → Layar 1",
    "active_id": 1,
    "laptop_ws_id": 2,
    "dual_active": true,
    "workspaces": [...]
  }
  ```

---

## Screen Streaming (WayVNC & Dual Display)

### `GET /api/vnc/status`
Return `wayvnc` status, active `mode` (`"mirror"` | `"dual"`), `preset` (`"hd"` | `"laptop"` | `"portrait"`), `quality` (`"eco"` | `"smooth"` | `"sharp"` | `"compat"`), `gpu_active`, `max_fps`, `output`, `width`, and `height`.

### `POST /api/vnc/start`
Spawn `wayvnc --gpu --render-cursor --max-fps=<30|60> -o <output> 127.0.0.1 <vnc_port>` (automatically falling back to CPU mode if VA-API/DRM is unavailable) and wait until ready.

### `POST /api/vnc/mode`
Switch between **Mirror** (primary laptop output) and **Dual** (independent Hyprland headless output `kuroko-phone`), resize resolution preset (`hd` = `1280×720`, `laptop` = primary native, `portrait` = `540×960`), and/or change stream quality (`eco`: ~1.3 Mbps 30fps GPU H.264, `smooth`: ~2.5 Mbps 60fps GPU H.264, `sharp`: ~7.8 Mbps 60fps GPU H.264, `compat`: CPU Tight JPEG 30fps). All fields are optional.

- **Body**:
  ```json
  { "mode": "dual", "preset": "hd", "quality": "smooth" }
  ```
- **Response**:
  ```json
  {
    "running": true,
    "port": 5900,
    "mode": "dual",
    "preset": "hd",
    "quality": "smooth",
    "gpu_active": true,
    "max_fps": 60,
    "output": "kuroko-phone",
    "width": 1280,
    "height": 720
  }
  ```

### `POST /api/vnc/stop`
Terminate the managed `wayvnc` child process.

### `WS /ws/vnc`
Binary WebSocket-to-TCP bridge (`TCP_NODELAY`, 128 KB read buffer) forwarding raw RFB / Open-H.264 protocol frames to `127.0.0.1:<vnc_port>` (consumed by `noVNC` + `SafeH264Decoder`).

---

## Zero-Video Remote (Touchpad, Big Keyboard & Media)

### `WS /ws/remote`
Ultra-low-latency binary WebSocket driving native Wayland virtual devices (`zwlr_virtual_pointer_v1` + `zwp_virtual_keyboard_v1`) directly in userspace without running `wayvnc`. All held buttons and modifier keys are automatically released on disconnect.

- **Binary Client → Server Frames (little-endian, 1/16 px fixed-point)**:
  - `0x01` Move: `[0x01, dx: i16, dy: i16]`
  - `0x02` Button: `[0x02, btn: u8 (1=L, 2=R, 3=M), down: u8]`
  - `0x03` Smooth 2D Scroll: `[0x03, dx: i16, dy: i16, stop: u8]` (`wl_pointer::AxisSource::Finger`)
  - `0x04` Pinch Zoom: `[0x04, delta: i16]` (temporary `Ctrl` + scroll axis)
  - `0x05` Hardware Key: `[0x05, evdev_code: u16, down: u8, wire_mods: u8]`
  - `0x06` 4-Finger Live Window Drag: `[0x06, phase: u8 (0=start, 1=move, 2=end), dx: i16, dy: i16]` (`Super + Left-Drag`)
- **Text Client → Server Frames**: `"release"` releases all held keys/buttons.

### `GET /api/remote/status`
Returns active media metadata (`playerctl`), PipeWire output volume & mute (`wpctl`), laptop backlight percentage (`brightnessctl`), and active Hyprland workspace/window title.

### `POST /api/remote/volume`
Adjust or set PipeWire output volume (`{ "percent": 0..120 }` | `{ "delta": -25..25 }` | `{ "toggle_mute": true }`).

### `POST /api/remote/brightness`
Adjust or set laptop backlight brightness (`{ "percent": 2..100 }` | `{ "delta": -25..25 }`).

---

## PipeWire Virtual Microphone

### `WS /ws/mic?trigger_agy=1`
Stream phone microphone audio into a temporary PipeWire `Audio/Source/Virtual` node (`kuroko_mic`) set as the system default input source.

- **Query Parameters**:
  - `trigger_agy` (`0` or `1`, default `1`): automatically trigger the voice hotkey (`voice_trigger_cmd` → `~/.local/bin/hypr-agy-voice.sh` → `F5`) on connect and on stop.
- **Client → Server frames**:
  - **Binary**: Raw 16 kHz, 1-channel, signed 16-bit little-endian (`s16le`) PCM audio chunks.
  - **Text**: `"stop"` triggers the stop hotkey, flushes remaining audio, sends a clean WebSocket Close frame, restores the previous default audio source, and unloads `kuroko_mic`.
- **Server → Client frames**:
  - **Text**: `{"status":"recording"}` once the PipeWire link (`kuroko_feed:output_MONO` → `kuroko_mic:input_MONO`) is active.

---

## Terminal & `tmux`

### `GET /api/tmux`
List active `tmux` sessions on the laptop.

- **Response**:
  ```json
  {
    "sessions": [
      { "name": "agy-kuroko", "windows": 1, "attached": true }
    ]
  }
  ```

### `WS /ws/term?session=<name>&cols=80&rows=24`
Attach to (or create) a `tmux` session inside an async `portable-pty` shell.

- **Query Parameters**:
  - `session`: `[a-zA-Z0-9_-]{1,32}` (default `"vibe"`)
  - `cols`, `rows`: initial terminal dimensions (clamped to safe ranges)
- **Client → Server frames**:
  - **Text JSON**: `{"type":"input","data":"ls\r"}` or `{"type":"resize","cols":120,"rows":36}`
  - **Binary**: Raw bytes written directly to the PTY
- **Server → Client frames**:
  - **Binary**: Raw ANSI/VT100 terminal output stream

---

## Files & Git (Headless Backend Endpoints)

All paths are canonicalized and strictly confined within `config.root_dir` (`$HOME`).

### `GET /api/files?path=<relative_or_home_path>`
List directory contents and detect whether the directory is inside a Git repository.

### `GET /api/file?path=<path>`
Read a text file (truncated cleanly if above size limit).

### `GET /api/git?path=<path>`
Return current Git `branch`, short `status`, and `diff` for a repository directory.

---

## Dev Ports & Reverse Proxy (Headless Backend Endpoints)

### `GET /api/ports`
Scan listening TCP dev ports via `ss -tlnp` (excluding internal Kuroko/VNC/SSH ports) and report any active Tailscale bridges.

### `POST /api/ports/bridge/{port}` / `DELETE /api/ports/bridge/{port}`
Expose or tear down a Tailscale-bound TCP bridge forwarding to `127.0.0.1:{port}`.

### `ANY /preview/{port}` & `ANY /preview/{port}/{*path}`
Authenticated HTTP reverse proxy to `http://127.0.0.1:{port}/...`.

---

## System & Notifications (Headless Backend Endpoints)

### `GET /api/system`
Return host OS, uptime, CPU %, RAM used/total MB, disk used/total GB, battery %, Tailscale IP/MagicDNS/online state, VNC state, and `sshd` status.

### `POST /api/system/action`
Body: `{ "action": "dpms_on" | "dpms_off" | "lock" }`.

### `GET /api/notify/config` / `POST /api/notify/config` / `POST /api/notify/send`
Inspect, update (`bot_token`, `chat_id`), or send a Telegram Bot API message (shared with `kuroko notify <message>`).
