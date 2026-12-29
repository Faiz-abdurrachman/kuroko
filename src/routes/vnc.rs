use axum::{
    Json,
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    response::IntoResponse,
};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::{
    process::Stdio,
    sync::{Arc, atomic::Ordering},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    process::Command,
};
use tracing::{info, warn};

use crate::{
    env_detect::detect_wayland_env,
    error::AppError,
    routes::hypr::{
        clamp_floating_windows, find_virtual_monitor, pick_initial_phone_workspace,
        pick_primary_monitor, read_monitors, read_no_warps, rescue_and_remove_virtual_output,
        run_hyprctl, switch_phone_workspace,
    },
    state::{
        AppState, DisplayMode, DisplayPreset, StreamQuality, VIRTUAL_OUTPUT_NAME, VIRTUAL_OUTPUT_X,
    },
};

const MAX_VNC_BRIDGES: u64 = 8;

#[derive(Debug, Serialize)]
pub struct VncStatus {
    pub running: bool,
    pub port: u16,
    pub mode: DisplayMode,
    pub preset: DisplayPreset,
    pub quality: StreamQuality,
    pub gpu_active: bool,
    pub max_fps: u32,
    pub output: Option<String>,
    pub width: u32,
    pub height: u32,
    pub exited_dual: bool,
}

#[derive(Debug, Deserialize)]
pub struct SetModePayload {
    pub mode: Option<DisplayMode>,
    pub preset: Option<DisplayPreset>,
    pub quality: Option<StreamQuality>,
}

async fn is_vnc_port_open(port: u16) -> bool {
    matches!(
        tokio::time::timeout(
            Duration::from_millis(300),
            TcpStream::connect(("127.0.0.1", port)),
        )
        .await,
        Ok(Ok(_))
    )
}

async fn is_wayvnc_alive(state: &AppState) -> bool {
    let mut guard = state.vnc_child.lock().await;
    if let Some(child) = guard.as_mut() {
        match child.try_wait() {
            Ok(None) => return true,
            _ => *guard = None,
        }
    }
    false
}

fn preset_dimensions(preset: DisplayPreset, primary_w: u32, primary_h: u32) -> (u32, u32) {
    match preset {
        DisplayPreset::Hd => (1280, 720),
        DisplayPreset::Laptop => {
            if primary_w >= 640 && primary_h >= 480 {
                (primary_w, primary_h)
            } else {
                (1366, 768)
            }
        }
        DisplayPreset::Portrait => (540, 960),
    }
}

async fn stop_wayvnc_process(state: &AppState) {
    let mut guard = state.vnc_child.lock().await;
    if let Some(mut child) = guard.take() {
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
    drop(guard);
    *state.vnc_gpu_active.write().await = false;
    *state.vnc_target_output.write().await = None;

    for _ in 0..10 {
        if !is_vnc_port_open(state.config.vnc_port).await {
            break;
        }
        tokio::time::sleep(Duration::from_millis(60)).await;
    }
}

async fn ensure_virtual_output(preset: DisplayPreset) -> Result<(u32, u32), AppError> {
    let monitors = read_monitors().await;
    let primary = pick_primary_monitor(&monitors).cloned();
    let (primary_w, primary_h, primary_ws) = primary
        .as_ref()
        .map(|m| (m.width, m.height, m.active_ws))
        .unwrap_or((1366, 768, 1));
    let primary_name = primary
        .as_ref()
        .map(|m| m.name.clone())
        .unwrap_or_else(|| "eDP-1".to_owned());

    let (w, h) = preset_dimensions(preset, primary_w, primary_h);
    let existed = find_virtual_monitor(&monitors).is_some();

    if !existed {
        run_hyprctl(&["output", "create", "headless", VIRTUAL_OUTPUT_NAME]).await?;
        tokio::time::sleep(Duration::from_millis(160)).await;
    }

    let spec = format!("{VIRTUAL_OUTPUT_NAME},{w}x{h}@60,{VIRTUAL_OUTPUT_X}x0,1");
    if let Err(err) = run_hyprctl(&["keyword", "monitor", &spec]).await {
        if !existed {
            let _ = rescue_and_remove_virtual_output().await;
        }
        return Err(err);
    }
    tokio::time::sleep(Duration::from_millis(180)).await;

    let refreshed = read_monitors().await;
    let vmon_ws = find_virtual_monitor(&refreshed)
        .map(|m| m.active_ws)
        .unwrap_or(-1);

    if !existed || vmon_ws <= 0 || vmon_ws == primary_ws {
        let chosen_ws = pick_initial_phone_workspace(primary_ws).await;
        let _ = switch_phone_workspace(chosen_ws).await;
    }

    if let Some(pm) = &primary
        && primary_ws > 0
    {
        let after = read_monitors().await;
        if let Some(cur_pm) = after.iter().find(|m| m.name == pm.name)
            && cur_pm.active_ws != primary_ws
        {
            let orig_no_warps = read_no_warps().await;
            let restore_nw = if orig_no_warps { "true" } else { "false" };
            let batch = format!(
                "keyword cursor:no_warps true ; dispatch moveworkspacetomonitor {primary_ws} {} ; dispatch focusmonitor {} ; dispatch workspace {primary_ws} ; keyword cursor:no_warps {restore_nw}",
                pm.name, pm.name
            );
            if run_hyprctl(&["--batch", &batch]).await.is_err() {
                let _ = run_hyprctl(&["keyword", "cursor:no_warps", restore_nw]).await;
            }
        }
    } else {
        let _ = run_hyprctl(&["dispatch", "focusmonitor", &primary_name]).await;
    }

    clamp_floating_windows().await;
    tokio::time::sleep(Duration::from_millis(280)).await;

    Ok((w, h))
}

async fn remove_virtual_output() -> bool {
    rescue_and_remove_virtual_output().await
}

async fn spawn_wayvnc_once(
    state: &AppState,
    target_output: Option<&str>,
    max_fps: u32,
    use_gpu: bool,
) -> Result<(), AppError> {
    let port = state.config.vnc_port;
    let wenv = detect_wayland_env();
    let wayland_display = wenv.wayland_display.ok_or_else(|| {
        AppError::Internal(
            "WAYLAND_DISPLAY tidak terdeteksi — pastikan sesi Hyprland sedang aktif".to_owned(),
        )
    })?;

    let mut guard = state.vnc_child.lock().await;
    if let Some(child) = guard.as_mut()
        && let Ok(Some(_)) = child.try_wait()
    {
        *guard = None;
    }

    if guard.is_none() {
        let mut cmd = Command::new("wayvnc");
        if use_gpu {
            cmd.arg("--gpu");
        }
        cmd.args(["--render-cursor", &format!("--max-fps={max_fps}")]);
        if let Some(out) = target_output {
            cmd.args(["-o", out]);
        }
        cmd.args(["127.0.0.1", &port.to_string()])
            .env("XDG_RUNTIME_DIR", &wenv.xdg_runtime_dir)
            .env("WAYLAND_DISPLAY", &wayland_display)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);

        if let Some(sig) = &wenv.hyprland_signature {
            cmd.env("HYPRLAND_INSTANCE_SIGNATURE", sig);
        }

        let child = cmd
            .spawn()
            .map_err(|e| AppError::Internal(format!("gagal menjalankan wayvnc: {e}")))?;
        *guard = Some(child);
        *state.vnc_target_output.write().await = target_output.map(str::to_owned);
        info!(
            "spawned wayvnc on 127.0.0.1:{port} (output={}, gpu={use_gpu}, max_fps={max_fps}, WAYLAND_DISPLAY={wayland_display})",
            target_output.unwrap_or("default")
        );
    }
    drop(guard);

    for _ in 0..25 {
        if is_vnc_port_open(port).await {
            *state.vnc_gpu_active.write().await = use_gpu;
            return Ok(());
        }
        {
            let mut guard = state.vnc_child.lock().await;
            if let Some(child) = guard.as_mut()
                && let Ok(Some(status)) = child.try_wait()
            {
                *guard = None;
                *state.vnc_target_output.write().await = None;
                *state.vnc_gpu_active.write().await = false;
                return Err(AppError::Internal(format!(
                    "wayvnc berhenti saat startup (gpu={use_gpu}, status={status})"
                )));
            }
        }
        tokio::time::sleep(Duration::from_millis(120)).await;
    }

    // Reap hung wayvnc instead of leaving it orphaned in state.vnc_child.
    stop_wayvnc_process(state).await;
    Err(AppError::Internal(
        "wayvnc timeout saat menunggu port VNC".to_owned(),
    ))
}

fn should_use_gpu_for_output(quality: StreamQuality, target_output: Option<&str>) -> bool {
    quality.use_gpu() && target_output != Some(VIRTUAL_OUTPUT_NAME)
}

async fn spawn_wayvnc_for_output(
    state: &AppState,
    target_output: Option<&str>,
    quality: StreamQuality,
) -> Result<(), AppError> {
    let max_fps = quality.max_fps();
    if should_use_gpu_for_output(quality, target_output) {
        match spawn_wayvnc_once(state, target_output, max_fps, true).await {
            Ok(()) => return Ok(()),
            Err(err) => {
                warn!("wayvnc --gpu gagal ({err}); fallback ke mode CPU");
                stop_wayvnc_process(state).await;
            }
        }
    }
    spawn_wayvnc_once(state, target_output, max_fps, false).await
}

async fn current_vnc_status(state: &AppState, exited_dual: bool) -> VncStatus {
    let port = state.config.vnc_port;
    let running = is_wayvnc_alive(state).await;
    let mode = *state.display_mode.read().await;
    let preset = *state.display_preset.read().await;
    let quality = *state.stream_quality.read().await;
    let gpu_active = running && *state.vnc_gpu_active.read().await;
    let monitors = read_monitors().await;

    let active_mon = match mode {
        DisplayMode::Dual => find_virtual_monitor(&monitors).or_else(|| pick_primary_monitor(&monitors)),
        DisplayMode::Mirror => pick_primary_monitor(&monitors),
    };

    let (output, width, height) = active_mon
        .map(|m| (Some(m.name.clone()), m.width, m.height))
        .unwrap_or((None, 1366, 768));

    VncStatus {
        running,
        port,
        mode,
        preset,
        quality,
        gpu_active,
        max_fps: quality.max_fps(),
        output,
        width,
        height,
        exited_dual,
    }
}

pub async fn vnc_status(State(state): State<Arc<AppState>>) -> Json<VncStatus> {
    Json(current_vnc_status(&state, false).await)
}

pub async fn vnc_start(State(state): State<Arc<AppState>>) -> Result<Json<VncStatus>, AppError> {
    let _op = state.vnc_op_lock.lock().await;
    let mode = *state.display_mode.read().await;
    let preset = *state.display_preset.read().await;
    let quality = *state.stream_quality.read().await;
    let monitors_before = read_monitors().await;
    let virtual_exists = find_virtual_monitor(&monitors_before).is_some();
    let alive = is_wayvnc_alive(&state).await;

    let mut exited_dual = false;
    let target_output: Option<String> = match mode {
        DisplayMode::Dual => {
            if !virtual_exists || !alive {
                ensure_virtual_output(preset).await?;
            }
            Some(VIRTUAL_OUTPUT_NAME.to_owned())
        }
        DisplayMode::Mirror => {
            if virtual_exists {
                exited_dual = remove_virtual_output().await;
            }
            let refreshed = read_monitors().await;
            pick_primary_monitor(&refreshed).map(|m| m.name.clone())
        }
    };

    let cur_out = state.vnc_target_output.read().await.clone();
    let wrong_output = cur_out != target_output;
    let needs_spawn = !alive || wrong_output || (mode == DisplayMode::Dual && !virtual_exists) || exited_dual;
    if needs_spawn {
        if alive {
            stop_wayvnc_process(&state).await;
        }
        if let Err(err) = spawn_wayvnc_for_output(&state, target_output.as_deref(), quality).await {
            if mode == DisplayMode::Dual && !virtual_exists {
                let _ = remove_virtual_output().await;
                *state.display_mode.write().await = DisplayMode::Mirror;
            }
            return Err(err);
        }
    }

    Ok(Json(current_vnc_status(&state, exited_dual).await))
}

pub async fn vnc_set_mode(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<SetModePayload>,
) -> Result<Json<VncStatus>, AppError> {
    let _op = state.vnc_op_lock.lock().await;
    let prev_mode = *state.display_mode.read().await;
    let prev_preset = *state.display_preset.read().await;
    let prev_quality = *state.stream_quality.read().await;
    let next_mode = payload.mode.unwrap_or(prev_mode);
    let next_preset = payload.preset.unwrap_or(prev_preset);
    let next_quality = payload.quality.unwrap_or(prev_quality);
    let monitors_before = read_monitors().await;
    let virtual_exists = find_virtual_monitor(&monitors_before).is_some();
    let virtual_missing = !virtual_exists;

    let wayvnc_profile_changed = prev_quality.use_gpu() != next_quality.use_gpu()
        || prev_quality.max_fps() != next_quality.max_fps();

    let needs_restart = prev_mode != next_mode
        || (next_mode == DisplayMode::Dual && (prev_preset != next_preset || virtual_missing))
        || (next_mode == DisplayMode::Mirror && virtual_exists)
        || wayvnc_profile_changed
        || !is_wayvnc_alive(&state).await;

    if needs_restart {
        stop_wayvnc_process(&state).await;
    }

    let mut exited_dual = false;
    let target_output: Option<String> = match next_mode {
        DisplayMode::Dual => {
            if prev_mode != DisplayMode::Dual || prev_preset != next_preset || virtual_missing {
                if let Err(err) = ensure_virtual_output(next_preset).await {
                    let _ = remove_virtual_output().await;
                    *state.display_mode.write().await = DisplayMode::Mirror;
                    *state.vnc_gpu_active.write().await = false;
                    *state.vnc_target_output.write().await = None;
                    return Err(err);
                }
            }
            Some(VIRTUAL_OUTPUT_NAME.to_owned())
        }
        DisplayMode::Mirror => {
            if prev_mode != DisplayMode::Mirror || virtual_exists {
                exited_dual = remove_virtual_output().await;
            }
            let monitors = read_monitors().await;
            pick_primary_monitor(&monitors).map(|m| m.name.clone())
        }
    };

    if needs_restart
        && let Err(err) = spawn_wayvnc_for_output(&state, target_output.as_deref(), next_quality).await
    {
        if next_mode == DisplayMode::Dual {
            let _ = remove_virtual_output().await;
            *state.display_mode.write().await = DisplayMode::Mirror;
        }
        return Err(err);
    }

    *state.display_mode.write().await = next_mode;
    *state.display_preset.write().await = next_preset;
    *state.stream_quality.write().await = next_quality;

    Ok(Json(current_vnc_status(&state, exited_dual).await))
}

pub async fn vnc_stop(State(state): State<Arc<AppState>>) -> Result<Json<VncStatus>, AppError> {
    let _op = state.vnc_op_lock.lock().await;
    stop_wayvnc_process(&state).await;
    let exited_dual = remove_virtual_output().await;
    *state.display_mode.write().await = DisplayMode::Mirror;
    Ok(Json(current_vnc_status(&state, exited_dual).await))
}

pub async fn ws_vnc(
    State(state): State<Arc<AppState>>,
    ws: WebSocketUpgrade,
) -> Result<impl IntoResponse, AppError> {
    let active = state.vnc_bridge_count.fetch_add(1, Ordering::AcqRel);
    if active >= MAX_VNC_BRIDGES {
        state.vnc_bridge_count.fetch_sub(1, Ordering::AcqRel);
        return Err(AppError::RateLimited(2));
    }
    Ok(ws
        .protocols(["binary"])
        .on_upgrade(move |socket| bridge_vnc(socket, state)))
}

struct BridgeGuard(Arc<AppState>);
impl Drop for BridgeGuard {
    fn drop(&mut self) {
        self.0.vnc_bridge_count.fetch_sub(1, Ordering::AcqRel);
    }
}

const WS_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(15);
const WS_IDLE_CLIENT_TIMEOUT: Duration = Duration::from_secs(60);

async fn bridge_vnc(socket: WebSocket, state: Arc<AppState>) {
    let _guard = BridgeGuard(Arc::clone(&state));
    let port = state.config.vnc_port;
    let stream = match tokio::time::timeout(
        Duration::from_secs(3),
        TcpStream::connect(("127.0.0.1", port)),
    )
    .await
    {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => {
            warn!("failed connecting VNC bridge to 127.0.0.1:{port}: {e}");
            return;
        }
        Err(_) => {
            warn!("VNC bridge connect timed out on 127.0.0.1:{port}");
            return;
        }
    };
    let _ = stream.set_nodelay(true);

    let mode = *state.display_mode.read().await;
    let (mut tcp_read, mut tcp_write) = stream.into_split();
    let (mut ws_tx, mut ws_rx) = socket.split();
    let shutdown = state.shutdown.clone();

    let mut tcp_buf = vec![0u8; 128 * 1024];
    let mut ping_iv = tokio::time::interval(WS_KEEPALIVE_INTERVAL);
    ping_iv.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    ping_iv.tick().await;
    let mut last_client_rx = tokio::time::Instant::now();
    let mut bytes_tx: u64 = 0;
    let reason: &'static str;

    loop {
        tokio::select! {
            _ = shutdown.cancelled() => {
                reason = "shutdown";
                break;
            }
            _ = ping_iv.tick() => {
                if last_client_rx.elapsed() > WS_IDLE_CLIENT_TIMEOUT {
                    reason = "client_ping_timeout";
                    break;
                }
                if !matches!(
                    tokio::time::timeout(
                        Duration::from_secs(5),
                        ws_tx.send(Message::Ping(Bytes::from_static(b"k"))),
                    ).await,
                    Ok(Ok(()))
                ) {
                    reason = "ws_ping_failed";
                    break;
                }
            }
            res = tcp_read.read(&mut tcp_buf) => {
                match res {
                    Ok(0) => {
                        reason = "wayvnc_eof";
                        break;
                    }
                    Err(_) => {
                        reason = "wayvnc_read_err";
                        break;
                    }
                    Ok(n) => {
                        bytes_tx += n as u64;
                        let frame = Bytes::copy_from_slice(&tcp_buf[..n]);
                        if !matches!(
                            tokio::time::timeout(
                                Duration::from_secs(10),
                                ws_tx.send(Message::Binary(frame)),
                            ).await,
                            Ok(Ok(()))
                        ) {
                            reason = "ws_send_failed";
                            break;
                        }
                    }
                }
            }
            maybe_msg = ws_rx.next() => {
                match maybe_msg {
                    Some(Ok(Message::Binary(data))) => {
                        last_client_rx = tokio::time::Instant::now();
                        if !matches!(
                            tokio::time::timeout(
                                Duration::from_secs(5),
                                tcp_write.write_all(&data),
                            ).await,
                            Ok(Ok(()))
                        ) {
                            reason = "wayvnc_write_err";
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) | Some(Ok(Message::Ping(_))) | Some(Ok(Message::Text(_))) => {
                        last_client_rx = tokio::time::Instant::now();
                    }
                    Some(Ok(Message::Close(_))) => {
                        reason = "ws_close";
                        break;
                    }
                    None => {
                        reason = "ws_eof";
                        break;
                    }
                    Some(Err(_)) => {
                        reason = "ws_read_err";
                        break;
                    }
                }
            }
        }
    }

    info!("vnc bridge closed (mode={mode:?}, reason={reason}, bytes_tx={bytes_tx})");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preset_dimensions_resolve_all_modes() {
        assert_eq!(preset_dimensions(DisplayPreset::Hd, 1920, 1080), (1280, 720));
        assert_eq!(
            preset_dimensions(DisplayPreset::Laptop, 1366, 768),
            (1366, 768)
        );
        assert_eq!(preset_dimensions(DisplayPreset::Laptop, 0, 0), (1366, 768));
        assert_eq!(
            preset_dimensions(DisplayPreset::Portrait, 1366, 768),
            (540, 960)
        );
    }

    #[test]
    fn stream_quality_profiles_map_gpu_and_fps() {
        assert!(StreamQuality::Eco.use_gpu());
        assert_eq!(StreamQuality::Eco.max_fps(), 30);
        assert!(StreamQuality::Smooth.use_gpu());
        assert_eq!(StreamQuality::Smooth.max_fps(), 60);
        assert!(StreamQuality::Sharp.use_gpu());
        assert_eq!(StreamQuality::Sharp.max_fps(), 60);
        assert!(!StreamQuality::Compat.use_gpu());
        assert_eq!(StreamQuality::Compat.max_fps(), 30);
    }

    #[test]
    fn disables_gpu_only_on_headless_virtual_output() {
        assert!(should_use_gpu_for_output(StreamQuality::Smooth, Some("eDP-1")));
        assert!(should_use_gpu_for_output(StreamQuality::Eco, None));
        assert!(!should_use_gpu_for_output(StreamQuality::Compat, Some("eDP-1")));
        assert!(!should_use_gpu_for_output(
            StreamQuality::Smooth,
            Some(VIRTUAL_OUTPUT_NAME)
        ));
    }
}
