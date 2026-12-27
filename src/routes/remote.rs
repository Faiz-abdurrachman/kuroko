use axum::{
    Json,
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    response::IntoResponse,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tokio::process::Command;
use tracing::warn;

use crate::{
    error::AppError,
    routes::hypr::read_basic_hypr_summary,
    state::AppState,
    wayland_input::{RemoteEvent, RemoteSession, parse_binary_event},
};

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

pub async fn read_volume() -> (u8, bool) {
    let Ok(out) = Command::new("wpctl")
        .args(["get-volume", "@DEFAULT_AUDIO_SINK@"])
        .output()
        .await
    else {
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
    let out = Command::new("brightnessctl")
        .arg("-m")
        .output()
        .await
        .ok()?;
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
    let status = Command::new("playerctl")
        .arg("status")
        .output()
        .await
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
        .unwrap_or_else(|| "Stopped".to_owned());

    if status == "Stopped" || status.is_empty() {
        return (String::new(), String::new(), "Stopped".to_owned());
    }

    let meta = Command::new("playerctl")
        .args(["metadata", "--format", "{{title}}\t{{artist}}"])
        .output()
        .await
        .ok()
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
        let _ = Command::new("wpctl")
            .args(["set-mute", "@DEFAULT_AUDIO_SINK@", "toggle"])
            .status()
            .await;
    } else if let Some(pct) = payload.percent {
        let clamped = pct.min(120);
        let arg = format!("{clamped}%");
        let _ = Command::new("wpctl")
            .args(["set-volume", "-l", "1.2", "@DEFAULT_AUDIO_SINK@", &arg])
            .status()
            .await;
    } else if let Some(delta) = payload.delta {
        let step = delta.unsigned_abs().clamp(1, 25);
        let arg = if delta >= 0 {
            format!("{step}%+")
        } else {
            format!("{step}%-")
        };
        let _ = Command::new("wpctl")
            .args(["set-volume", "-l", "1.2", "@DEFAULT_AUDIO_SINK@", &arg])
            .status()
            .await;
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
        let _ = Command::new("brightnessctl")
            .args(["set", &arg])
            .status()
            .await;
    } else if let Some(delta) = payload.delta {
        let step = delta.unsigned_abs().clamp(1, 25);
        let arg = if delta >= 0 {
            format!("+{step}%")
        } else {
            format!("{step}%-")
        };
        let _ = Command::new("brightnessctl")
            .args(["set", &arg])
            .status()
            .await;
    }

    let brightness = read_brightness().await.unwrap_or(50);
    Ok(Json(BrightnessResponse { brightness }))
}

pub async fn ws_remote(
    State(state): State<Arc<AppState>>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_remote_ws(socket, state))
}

async fn handle_remote_ws(mut socket: WebSocket, state: Arc<AppState>) {
    let session = match tokio::task::spawn_blocking(RemoteSession::spawn).await {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => {
            warn!("failed starting remote Wayland input session: {e}");
            let _ = socket
                .send(Message::Text(format!(r#"{{"error":"{}"}}"#, e.replace('"', "'")).into()))
                .await;
            return;
        }
        Err(e) => {
            warn!("remote session join error: {e}");
            return;
        }
    };

    let _ = socket
        .send(Message::Text(r#"{"status":"ready"}"#.into()))
        .await;

    let shutdown = state.shutdown.clone();
    loop {
        tokio::select! {
            _ = shutdown.cancelled() => break,
            maybe_msg = socket.next() => {
                match maybe_msg {
                    Some(Ok(Message::Binary(data))) => {
                        if let Some(ev) = parse_binary_event(&data)
                            && !session.send(ev)
                        {
                            break;
                        }
                    }
                    Some(Ok(Message::Text(txt))) => {
                        if txt.as_str() == "release" {
                            let _ = session.send(RemoteEvent::ReleaseAll);
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }

    // RemoteSession::drop sends Shutdown and releases all held buttons/keys cleanly
    drop(session);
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
