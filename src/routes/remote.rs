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
use std::{sync::Arc, time::Duration};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;
use tracing::warn;

use crate::{
    error::AppError,
    routes::hypr::read_basic_hypr_summary,
    state::AppState,
    wayland_input::{RemoteEvent, RemoteSession, parse_binary_event},
};

const CMD_TIMEOUT: Duration = Duration::from_secs(3);
const WS_REMOTE_PING_INTERVAL: Duration = Duration::from_secs(15);
const WS_REMOTE_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Serialize)]
pub struct RemoteStatus {
    pub media_title: String,
    pub media_artist: String,
    pub media_status: String,
    pub volume: u8,
    pub muted: bool,
    pub brightness: Option<u8>,
    pub active_ws: i32,
    pub active_title: String,
}

#[derive(Debug, Deserialize)]
pub struct VolumePayload {
    pub percent: Option<u8>,
    pub delta: Option<i8>,
    pub toggle_mute: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct VolumeResponse {
    pub volume: u8,
    pub muted: bool,
}

#[derive(Debug, Deserialize)]
pub struct BrightnessPayload {
    pub percent: Option<u8>,
    pub delta: Option<i8>,
}

#[derive(Debug, Serialize)]
pub struct BrightnessResponse {
    pub brightness: u8,
}

async fn run_cmd_output(prog: &str, args: &[&str]) -> Option<std::process::Output> {
    tokio::time::timeout(
        CMD_TIMEOUT,
        Command::new(prog).args(args).kill_on_drop(true).output(),
    )
    .await
    .ok()?
    .ok()
}

pub async fn read_volume() -> (u8, bool) {
    let Some(out) = run_cmd_output("wpctl", &["get-volume", "@DEFAULT_AUDIO_SINK@"]).await else {
        return (0, false);
    };
    if !out.status.success() {
        return (0, false);
    }
    parse_wpctl_volume(&String::from_utf8_lossy(&out.stdout))
}

pub fn parse_wpctl_volume(raw: &str) -> (u8, bool) {
    let muted = raw.contains("MUTED");
    let pct = raw
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<f32>().ok())
        .map(|v| (v * 100.0).round().clamp(0.0, 150.0) as u8)
        .unwrap_or(0);
    (pct, muted)
}

pub async fn read_brightness() -> Option<u8> {
    let out = run_cmd_output("brightnessctl", &["-m"]).await?;
    if !out.status.success() {
        return None;
    }
    parse_brightnessctl_m(&String::from_utf8_lossy(&out.stdout))
}

pub fn parse_brightnessctl_m(raw: &str) -> Option<u8> {
    let line = raw.lines().next()?;
    let pct_field = line.split(',').nth(3)?;
    pct_field.trim().trim_end_matches('%').parse::<u8>().ok()
}

async fn read_media() -> (String, String, String) {
    let status = run_cmd_output("playerctl", &["status"])
        .await
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
        .unwrap_or_else(|| "Stopped".to_owned());

    if status == "Stopped" || status.is_empty() {
        return (String::new(), String::new(), "Stopped".to_owned());
    }

    let meta = run_cmd_output("playerctl", &["metadata", "--format", "{{title}}\t{{artist}}"])
        .await
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
        .unwrap_or_default();

    let mut parts = meta.splitn(2, '\t');
    let title = parts.next().unwrap_or_default().trim().to_owned();
    let artist = parts.next().unwrap_or_default().trim().to_owned();
    (title, artist, status)
}

pub async fn get_status() -> Json<RemoteStatus> {
    let ((media_title, media_artist, media_status), (volume, muted), brightness, (active_ws, active_title)) =
        tokio::join!(
            read_media(),
            read_volume(),
            read_brightness(),
            read_basic_hypr_summary()
        );

    Json(RemoteStatus {
        media_title,
        media_artist,
        media_status,
        volume,
        muted,
        brightness,
        active_ws,
        active_title,
    })
}

pub async fn set_volume(
    Json(payload): Json<VolumePayload>,
) -> Result<Json<VolumeResponse>, AppError> {
    if payload.toggle_mute == Some(true) {
        let out = run_cmd_output("wpctl", &["set-mute", "@DEFAULT_AUDIO_SINK@", "toggle"])
            .await
            .ok_or_else(|| AppError::Internal("wpctl set-mute timed out".to_owned()))?;
        if !out.status.success() {
            return Err(AppError::Internal("wpctl set-mute failed".to_owned()));
        }
    } else if let Some(pct) = payload.percent {
        let clamped = pct.min(120);
        let arg = format!("{clamped}%");
        let out = run_cmd_output(
            "wpctl",
            &["set-volume", "-l", "1.2", "@DEFAULT_AUDIO_SINK@", &arg],
        )
        .await
        .ok_or_else(|| AppError::Internal("wpctl set-volume timed out".to_owned()))?;
        if !out.status.success() {
            return Err(AppError::Internal("wpctl set-volume failed".to_owned()));
        }
    } else if let Some(delta) = payload.delta {
        let step = delta.unsigned_abs().clamp(1, 25);
        let arg = if delta >= 0 {
            format!("{step}%+")
        } else {
            format!("{step}%-")
        };
        let out = run_cmd_output(
            "wpctl",
            &["set-volume", "-l", "1.2", "@DEFAULT_AUDIO_SINK@", &arg],
        )
        .await
        .ok_or_else(|| AppError::Internal("wpctl set-volume timed out".to_owned()))?;
        if !out.status.success() {
            return Err(AppError::Internal("wpctl set-volume failed".to_owned()));
        }
    }

    let (volume, muted) = read_volume().await;
    Ok(Json(VolumeResponse { volume, muted }))
}

pub async fn set_brightness(
    Json(payload): Json<BrightnessPayload>,
) -> Result<Json<BrightnessResponse>, AppError> {
    if let Some(pct) = payload.percent {
        let clamped = pct.clamp(2, 100);
        let arg = format!("{clamped}%");
        let out = run_cmd_output("brightnessctl", &["set", &arg])
            .await
            .ok_or_else(|| AppError::Internal("brightnessctl timed out".to_owned()))?;
        if !out.status.success() {
            return Err(AppError::BadRequest("Kontrol kecerahan tidak tersedia".to_owned()));
        }
    } else if let Some(delta) = payload.delta {
        let step = delta.unsigned_abs().clamp(1, 25);
        let arg = if delta >= 0 {
            format!("+{step}%")
        } else {
            format!("{step}%-")
        };
        let out = run_cmd_output("brightnessctl", &["set", &arg])
            .await
            .ok_or_else(|| AppError::Internal("brightnessctl timed out".to_owned()))?;
        if !out.status.success() {
            return Err(AppError::BadRequest("Kontrol kecerahan tidak tersedia".to_owned()));
        }
    }

    let brightness = read_brightness()
        .await
        .ok_or_else(|| AppError::BadRequest("Gagal membaca kecerahan layar".to_owned()))?;
    Ok(Json(BrightnessResponse { brightness }))
}

pub async fn ws_remote(
    State(state): State<Arc<AppState>>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    ws.max_message_size(64 * 1024)
        .on_upgrade(move |socket| handle_remote_ws(socket, state))
}

async fn handle_remote_ws(socket: WebSocket, state: Arc<AppState>) {
    let my_cancel = CancellationToken::new();
    let my_id = {
        let mut slot = state.remote_cancel.lock().await;
        let next_id = slot.as_ref().map(|(id, _)| id + 1).unwrap_or(1);
        if let Some((_, prev)) = slot.replace((next_id, my_cancel.clone())) {
            prev.cancel();
        }
        next_id
    };

    let (mut ws_tx, mut ws_rx) = socket.split();
    let session = match tokio::task::spawn_blocking(RemoteSession::spawn).await {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => {
            warn!("failed starting remote Wayland input session: {e}");
            let payload = serde_json::json!({ "error": e }).to_string();
            let _ = tokio::time::timeout(
                Duration::from_millis(400),
                ws_tx.send(Message::Text(payload.into())),
            )
            .await;
            let mut slot = state.remote_cancel.lock().await;
            if matches!(slot.as_ref(), Some((id, _)) if *id == my_id) {
                slot.take();
            }
            return;
        }
        Err(e) => {
            warn!("remote session join error: {e}");
            return;
        }
    };

    let _ = tokio::time::timeout(
        Duration::from_secs(2),
        ws_tx.send(Message::Text(r#"{"status":"ready"}"#.into())),
    )
    .await;

    let shutdown = state.shutdown.clone();
    let mut ping_iv = tokio::time::interval(WS_REMOTE_PING_INTERVAL);
    ping_iv.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    ping_iv.tick().await;
    let mut last_client_rx = tokio::time::Instant::now();

    loop {
        tokio::select! {
            _ = shutdown.cancelled() => break,
            _ = my_cancel.cancelled() => break,
            _ = ping_iv.tick() => {
                if last_client_rx.elapsed() > WS_REMOTE_IDLE_TIMEOUT {
                    warn!("remote ws client idle timeout — releasing all Wayland inputs");
                    break;
                }
                if !matches!(
                    tokio::time::timeout(
                        Duration::from_secs(5),
                        ws_tx.send(Message::Ping(Bytes::from_static(b"r"))),
                    ).await,
                    Ok(Ok(()))
                ) {
                    break;
                }
            }
            maybe_msg = ws_rx.next() => {
                match maybe_msg {
                    Some(Ok(Message::Binary(data))) => {
                        last_client_rx = tokio::time::Instant::now();
                        if let Some(ev) = parse_binary_event(&data)
                            && !session.send(ev)
                        {
                            break;
                        }
                    }
                    Some(Ok(Message::Text(txt))) => {
                        last_client_rx = tokio::time::Instant::now();
                        if txt.as_str() == "release" {
                            let _ = session.send(RemoteEvent::ReleaseAll);
                        }
                    }
                    Some(Ok(Message::Pong(_))) | Some(Ok(Message::Ping(_))) => {
                        last_client_rx = tokio::time::Instant::now();
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                }
            }
        }
    }

    // RemoteSession::drop sends Shutdown and joins the input thread so held modifiers/buttons release cleanly
    drop(session);
    let mut slot = state.remote_cancel.lock().await;
    if matches!(slot.as_ref(), Some((id, _)) if *id == my_id) {
        slot.take();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_wpctl_volume_and_mute() {
        assert_eq!(parse_wpctl_volume("Volume: 0.75\n"), (75, false));
        assert_eq!(parse_wpctl_volume("Volume: 1.00 [MUTED]\n"), (100, true));
        assert_eq!(parse_wpctl_volume("Volume: 0.00\n"), (0, false));
    }

    #[test]
    fn parses_brightnessctl_machine_output() {
        assert_eq!(
            parse_brightnessctl_m("amdgpu_bl1,backlight,65535,100%,65535\n"),
            Some(100)
        );
        assert_eq!(
            parse_brightnessctl_m("intel_backlight,backlight,400,42%,960\n"),
            Some(42)
        );
    }
}
