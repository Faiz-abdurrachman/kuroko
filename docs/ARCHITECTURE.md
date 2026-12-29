# Kuroko Architecture & Engineering Notes

This document explains how Kuroko's subsystems work internally and documents the non-obvious Linux, Wayland, PipeWire, and iOS Safari edge cases solved during development.

---

## 1. Single-Binary Embedded Architecture

Kuroko compiles the TypeScript/Vite PWA (`web/dist`) directly into the Rust executable using `rust-embed` (`src/routes/mod.rs`):

- `GET /api/*` and `GET /ws/*` route to Axum handlers.
- All other paths resolve against embedded assets in memory with `mime_guess` content types and gzip compression (`tower_http::compression::CompressionLayer`), falling back to `index.html` for SPA routes.
- The release profile enables `lto = "thin"`, `codegen-units = 1`, `opt-level = "s"`, and `strip = true`, producing a compact binary that idles around **~7 MB RSS** and **0.0% CPU**.

---

## 2. Dynamic Wayland & Hyprland Socket Discovery (`src/env_detect.rs`)

When `kuroko.service` runs under `systemd --user` with `loginctl enable-linger`, the daemon often starts **before** Hyprland initializes—meaning `WAYLAND_DISPLAY` and `HYPRLAND_INSTANCE_SIGNATURE` are missing from the service's inherited environment.

Instead of hardcoding socket names or requiring service restarts after every login, `detect_wayland_env()` inspects `$XDG_RUNTIME_DIR` (`/run/user/<uid>`) dynamically on every `hyprctl`, `wayvnc`, `wl-copy`, and PipeWire invocation:

1. Scans `/run/user/<uid>` for live `wayland-*` sockets (ignoring `.lock` files).
2. Scans `/run/user/<uid>/hypr/` for active Hyprland instance signature directories containing `.socket.sock`.
3. Injects `XDG_RUNTIME_DIR`, `WAYLAND_DISPLAY`, and `HYPRLAND_INSTANCE_SIGNATURE` explicitly into child processes.

---

## 3. On-Demand Wayland Screen Streaming (`src/routes/vnc.rs`)

Running a VNC server continuously wastes CPU/GPU cycles on an idle laptop. Kuroko spawns `wayvnc` strictly on demand:

1. When the phone enters the `Screen` tab, the frontend calls `POST /api/vnc/start`.
2. `vnc_start()` verifies if `wayvnc` is already listening on `127.0.0.1:<vnc_port>` (default `5900`). If not, it spawns `wayvnc --gpu --render-cursor --max-fps=<30|60> -o <output> 127.0.0.1 <vnc_port>` with the discovered Wayland environment (automatically falling back to CPU mode if DRM/VA-API is unavailable) and polls TCP readiness.
3. The phone connects via WebSocket to `/ws/vnc` over a `TCP_NODELAY` listener (`NoDelayListener` in `src/main.rs`), which opens a `TCP_NODELAY` `TcpStream` to `127.0.0.1:<vnc_port>` and proxies binary RFB/H.264 frames using a 128 KB buffer via `tokio::select!`.
4. Switching away from the `Screen` tab triggers `POST /api/vnc/stop` (and daemon shutdown kills the child process cleanly via `AppState::cleanup()`).

Because `wayvnc` binds exclusively to `127.0.0.1`, VNC is never directly reachable over the network—every connection must pass through Kuroko's authenticated `/ws/vnc` route over Tailscale.

### Zero-Copy GPU H.264 Video & Hardened WebCodecs (`web/src/h264_safe.ts`)

CPU-only RFB Tight/JPEG tiles saturate 2.4 GHz WiFi (~64 Mbps during video/scrolling) and stall frame pacing. With `--gpu`, `wayvnc` captures Wayland frames via DMA-BUF (`ext-image-copy-capture`) and encodes `open-h264` directly on the GPU (`h264_vaapi` on AMD/Intel), cutting bandwidth ~7.6× (~2.5 Mbps @ 60 FPS in `Smooth` mode, ~1.3 Mbps @ 30 FPS in `Eco` mode) while offloading decoding to the phone's hardware `VideoDecoder` (WebCodecs).

To avoid upstream `@novnc/novnc 1.6.0` WebCodecs freezes on iOS Safari, `web/src/h264_safe.ts` replaces `client._decoders[50]` with `SafeH264Decoder`:
- Fixes the upstream `self._profileIdc` typo leaking SPS headers across contexts.
- Calls `VideoDecoder.close()` on every context reset, eviction, or disconnect so iOS Safari's strict hardware decoder slot limit is never exhausted across Dual/Portrait resizes.
- Eliminates render-queue deadlocks (noVNC PR #2074) by draining dropped timestamps, resolving queued promises on decode errors or 2.5s WebKit silent-swallow timeouts, guarding `Display._scanRenderQ` against null frames, and auto-falling back to `compat` (Tight JPEG) on repeated fatal WebCodecs faults.

### Dual Independent Display (Extend Mode)

When switched to **Dual** mode via `POST /api/vnc/mode`, Kuroko turns your phone into an independent second monitor rather than mirroring the laptop panel:

1. Creates a native Hyprland headless monitor (`hyprctl output create headless kuroko-phone`) and sizes it live to the selected preset (`hd`: `1280×720`, `laptop`: native primary resolution, `portrait`: `540×960`) positioned beside the primary panel.
2. Assigns `kuroko-phone` to a non-conflicting positive workspace (`1..=10`) while guarding `eDP-1` so the laptop stays on its current workspace untouched.
3. Restarts `wayvnc --gpu` bound strictly to `-o kuroko-phone` so zero-copy H.264 capture and pointer coordinates stay isolated to the phone display.
4. All phone workspace switches use `moveworkspacetomonitor "<N> kuroko-phone"` + `focusmonitor kuroko-phone` + `workspace <N>`, and dedicated actions (`swap_screens`, `push_to_laptop`, `pull_from_laptop`) exchange workspaces or active windows between displays. Switching back to **Mirror** or shutting down `kuroko` cleanly removes `kuroko-phone` via `hyprctl output remove kuroko-phone`.

---

## 4. Virtual Trackpad, Pinch-Zoom & 2-Finger Scroll (`web/src/screen.ts`)

Raw touch-to-click mapping is unusable on a 1366×768 or 1920×1080 desktop viewed on a 5.4" phone screen. Kuroko places a transparent touch layer over the `noVNC` canvas and drives pointer events through `noVNC`'s RFB `_sendMouse(Math.round(cursorX * scale), Math.round(cursorY * scale), mask)`:

- **Single-finger state machine**:
  - Glide moves the virtual cursor with velocity-proportional gain. In CSS `force-landscape` mode (90° rotation), `(dx, dy)` deltas are rotated via `[dy, -dx]` so cursor motion matches the user's perceived screen axes.
  - Short tap (`< 240 ms`, `< 10 px` travel) emits a left click (`mask 1` → `0`).
  - Double-tap-and-hold enters drag mode (`mask 1` held until finger lifts).
- **Two-finger disambiguation (Scroll vs. Pinch-Zoom)**:
  - Naive distance-threshold checks let slight finger drift during 2-finger scrolling hijack the gesture into unintended pinch-zooming.
  - Kuroko latches `twoMode` once per gesture (`'scroll'` vs. `'pinch'`) by comparing inter-finger distance change (`pinchDelta`) against parallel midpoint movement (`parallelDelta`).
  - Scroll mode emits RFB wheel button pulses (`0x8` up / `0x10` down) with a 16 ms release pulse so Wayland clients register smooth discrete scroll steps.
  - Pinch mode transforms the `noVNC` host container with `translate3d(panX, panY, 0) scale(zoom)` clamped to `[1.0, 3.2]` and bounded pan offsets.

### Zero-Video Native Wayland Remote (`src/wayland_input.rs`, `src/routes/remote.rs`, `web/src/remote.ts`)

When using your phone as a wireless touchpad/keyboard next to the laptop, streaming video wastes battery and GPU cycles. Switching to the `Remote` tab calls `POST /api/vnc/stop` (0% GPU/video overhead) and connects to `/ws/remote`:

- **Pure Userspace Wayland Protocols**: A dedicated OS thread binds `zwlr_virtual_pointer_manager_v1` (v2) and `zwp_virtual_keyboard_manager_v1` (v1) via `wayland-client` using [`detect_wayland_env()`](../src/env_detect.rs) (which probes live Unix sockets so Hyprland restarts recover automatically).
- **Zero-Unsafe XKB Keymap**: Embeds a validated US QWERTY + nav/Fn/modifier XKB keymap materialized in an immediately-unlinked tmpfs file under `$XDG_RUNTIME_DIR`.
- **Precision Multi-Touch**: Emits `AxisSource::Finger` sub-pixel 2D scroll with kinetic inertia, `Ctrl`+axis pinch zoom, 3-finger workspace/launcher/fullscreen swipes, and 4-finger live window drag (`Super + BTN_LEFT`).
- **Stuck-Key Safety Guard**: Dropping the WebSocket (or tab/visibility hide) automatically releases every held mouse button, keycode, and XKB modifier bit.

---

## 5. Phone Mic → PipeWire Virtual Microphone (`src/routes/mic.rs`, `web/src/mic_stream.ts`)

Kuroko lets you speak into your phone and feed clean audio directly into any laptop voice consumer (such as `agy` CLI voice dictation triggered by `F5`):

```mermaid
sequenceDiagram
    participant iPhone as Phone Browser (WebAudio)
    participant WS as Kuroko /ws/mic
    participant PW as PipeWire (pactl / pw-cat / pw-link)
    participant App as Desktop App (e.g. agy)

    iPhone->>iPhone: Tap Mic (sync AudioContext.resume())
    iPhone->>WS: Connect WSS /ws/mic?trigger_agy=1
    WS->>PW: pactl load-module module-null-sink media.class=Audio/Source/Virtual sink_name=kuroko_mic
    WS->>PW: pactl set-default-source kuroko_mic
    WS->>PW: Spawn pw-cat --playback --raw --rate 16000 s16 (node.autoconnect=false)
    WS->>PW: Write 3200-byte prime + pw-link kuroko_feed:output_MONO -> kuroko_mic:input_MONO
    WS->>App: Trigger voice hotkey (hook script or Hyprland F5)
    loop While speaking
        iPhone->>WS: Binary frames (16 kHz mono Int16 PCM)
        WS->>PW: Write PCM to pw-cat stdin
        PW->>App: Live virtual microphone stream
    end
    iPhone->>WS: Text frame "stop"
    WS->>App: Trigger voice hotkey (stop & transcribe)
    WS->>iPhone: WebSocket Close frame
    WS->>PW: Restore original default source & unload kuroko_mic
```

### Engineering Notes on PipeWire 1.6 & iOS Safari

1. **Why `Audio/Source/Virtual` + `pw-link` instead of `module-remap-source`?**
   On PipeWire 1.6's PulseAudio compatibility layer, chaining `module-null-sink` (mono) into `module-remap-source` (stereo default) frequently leaves the monitor port unlinked or silent (`peak = 0`) for ALSA/PipeWire capture clients like `arecord` and `agy`. Creating a native `module-null-sink` with `media.class=Audio/Source/Virtual`, spawning `pw-cat` with `node.autoconnect=false` (so audio never leaks to laptop speakers), priming 100 ms of silence to materialize ports, and linking explicitly via `pw-link kuroko_feed:output_MONO kuroko_mic:input_MONO` delivers full-amplitude audio cleanly to every PulseAudio, PipeWire, and ALSA capture client.
2. **Why create `AudioContext` before `await getUserMedia()`?**
   iOS Safari strictly enforces user-gesture gating on WebAudio. Creating `new AudioContext()` *after* `await navigator.mediaDevices.getUserMedia(...)` loses the synchronous gesture context, causing Safari to leave `AudioContext` suspended and stream all-zero PCM frames. Creating and calling `audioCtx.resume()` synchronously at the start of the tap handler guarantees live microphone capture on iPhone.

### Laptop → Phone Audio Streaming (`src/routes/audio.rs`, `web/src/audio_out.ts`)

Kuroko also supports low-latency audio routing from the laptop to the phone inside the `Remote` tab (without streaming video):

- **Output modes**:
  - `Laptop` (default, 0 overhead)
  - `HP` (`mode=phone`): creates a `module-null-sink` named `kuroko_phone_out`, stores `prev_sink`, moves active sink-inputs and default sink to `kuroko_phone_out`, and streams `kuroko_phone_out.monitor` so the laptop goes silent while audio plays only on the phone.
  - `Keduanya` (`mode=both`): captures `<default_sink>.monitor` directly without touching default sink routing or muting the laptop.
- **Direct `libopus` FFI + `f32` capture**: Links system `libopus` (`OPUS_APPLICATION_RESTRICTED_LOWDELAY`, 48 kHz stereo, 20 ms frames, 96 kbps `OPUS_SIGNAL_MUSIC` ≈ 12 KB/s) with zero extra Cargo crates, plus `pcm48` (48 kHz stereo `s16le`) and `pcm24` (24 kHz mono `s16le`) modes. Capture runs `pw-cat --record --raw --target <sink> --properties stream.capture.sink=true --format f32 --latency 20ms -`: omitting `.monitor` and setting `stream.capture.sink=true` is mandatory on PipeWire 1.6 (a PulseAudio-style `<sink>.monitor` target silently falls back to the laptop mic!), and `f32` avoids `s16` wrapping distortion when sink volume exceeds 100%.
- **Frontend jitter-buffered playback**: `web/src/audio_out.ts` creates/resumes `AudioContext({ latencyHint: 'interactive' })` synchronously inside the user gesture, sets `navigator.audioSession.type = 'playback'` (iOS 17+ silent-switch bypass), decodes `0x01` Opus frames via WebCodecs `AudioDecoder` (auto-falling back to `pcm24` if unsupported or after decode errors), and plays through an inline `AudioWorkletProcessor` ring buffer (45 ms prebuffer, 145 ms overflow snap-back to prevent cumulative drift).
- **Restore safety**: Each `/ws/audio` session carries a monotonic ID (`audio_seq` + `audio_cancel`) under `audio_lock`. `restore_audio_routing()` refuses to override the user's active Bluetooth/physical sink unless `kuroko_phone_out` is actually present or set as default, and triggers on `Laptop` toggle, WS `"stop"`/close, `pagehide`/`beforeunload` (`keepalive`), or daemon shutdown (`AppState::cleanup()`).

---

## 6. Direct Paste, Real Wayland Enter & Live Hyprland Binds (`src/routes/hypr.rs`)

- **Text Injection (`type_text`)**: Rather than simulating slow key-by-key typing (which breaks Unicode, punctuation, and keyboard layouts), Kuroko copies the text to Wayland's clipboard with `wl-copy`, inspects `hyprctl activewindow -j` to check whether the focused window is a terminal (`kitty`, `alacritty`, `foot`, `wezterm`, `ghostty`, `konsole`, `tmux`), and dispatches `CTRL SHIFT, V` for terminals or `CTRL, V` for GUI applications via `hyprctl dispatch sendshortcut`.
- **Real Wayland `Enter`**: Sending `Return` via `hyprctl sendshortcut` can be ignored by certain TUI apps; instead, the frontend uses `rfb.sendKey(0xff0d, 'Enter')`, which travels through `wayvnc`'s `zwp-virtual-keyboard` protocol as an authentic hardware key event.
- **Dynamic Keybind Matching (`match_bind`)**: Queries `hyprctl binds -j` at runtime so Kuroko automatically respects your personal Hyprland configuration (including HyDE or custom launcher bindings) rather than hardcoding app commands like `kitty` or `rofi`.

---

## 7. Async PTY + `tmux` Bridge (`src/routes/terminal.rs`)

`portable-pty` exposes synchronous `Read`/`Write` file descriptors. To prevent stalling Tokio worker threads:

- PTY reads run inside a dedicated `tokio::task::spawn_blocking` loop forwarding byte chunks through a bounded `tokio::sync::mpsc::channel(64)` to the WebSocket writer task.
- PTY writes are serialized via `Arc<std::sync::Mutex<Box<dyn Write + Send>>>` inside `spawn_blocking`.
- Session names are strictly validated (`[a-zA-Z0-9_-]{1,32}`) before being passed to `tmux new-session -A -s <name>`.
- `GET /api/tmux` sorts live `agy-*` sessions first by most recent `#{session_activity}` so mobile attaches directly to the active coding session.
- `/ws/term` sends WebSocket `Ping` keepalives every `15s` (with `60s` idle timeout and `10s` send timeout) so cellular/4G connections stay stable when idle.
- **Zero-Video `Term-First` startup**: opening Kuroko with `?tab=term` (or returning to the remembered `kuroko_last_tab`) skips `screenCtrl.onActivate()`, leaving `wayvnc` stopped (`0` video/GPU overhead). Native clients (`Termius` / `Termux` + `mosh`) can also connect over Tailscale SSH for maximum battery/bandwidth savings.

---

## 8. Mobile Safari / iOS Viewport Hardening (`web/src/main.ts`, `web/src/styles.css`)

1. **Keyboard open/close stuck viewport**: iOS Safari shifts `visualViewport.offsetTop` when focusing an input and sometimes omits the final `resize` event on blur. Kuroko sets `font-size: 16px` on inputs (preventing Safari auto-zoom), listens to `visualViewport` + `focusin`/`focusout` with staggered `60 / 220 / 450 ms` settle timers, removes inline `--app-height` on dismiss so CSS falls back cleanly to `100dvh`, and resets `window.scrollTo(0, 0)`.
2. **CSS `force-landscape` VNC scaling**: Under `transform: rotate(90deg)`, `noVNC`'s internal `getBoundingClientRect()` sees swapped dimensions and shrinks the canvas. CSS overrides `body.force-landscape .vnc-canvas-host > div` and `canvas` with `width: 100% !important; height: 100% !important; object-fit: contain !important;`.
3. **Accidental double-tap zoom on quick-keys**: Rapidly tapping `⌫` or `Alt+⌫` on iOS triggers Safari double-tap zoom. Applying `touch-action: manipulation` across buttons and calling `preventDefault()` on `gesturestart` and `dblclick` limits zooming exclusively to intentional 2-finger pinches on the Screen canvas.

---

## 9. Security Model

| Boundary | Protection |
| :--- | :--- |
| **Transport** | Tailscale WireGuard peer-to-peer mesh + Tailscale Serve private HTTPS TLS (never exposed to the public internet) |
| **Authentication** | Constant-time PIN comparison (`subtle::ConstantTimeEq`) + in-memory lockout (5 failed attempts → 60 s cooldown) |
| **Sessions** | `kuroko_session` cookie signed with HMAC-SHA256 (`v1.<exp>.<sig>`), `HttpOnly`, `SameSite=Lax`, 30-day expiry |
| **Secrets at Rest** | `~/.config/kuroko/config.toml` created with `0600` owner-only permissions |
| **Filesystem Scope** | `resolve_scoped_path()` canonicalizes every requested path and rejects anything escaping `$HOME` (`403 Forbidden`) |
| **Local Services** | `wayvnc` binds strictly to `127.0.0.1`; port bridges bind strictly to the machine's Tailscale IP |
