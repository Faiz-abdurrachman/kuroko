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
use serde::Serialize;
use std::{process::Stdio, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    process::Command,
};
use tracing::{info, warn};

use crate::{env_detect::detect_wayland_env, error::AppError, state::AppState};

#[derive(Debug, Serialize)]
pub struct VncStatus {
    pub running: bool,
    pub port: u16,
}

async fn is_vnc_port_open(port: u16) -> bool {
    TcpStream::connect(("127.0.0.1", port)).await.is_ok()
}

pub async fn vnc_status(State(state): State<Arc<AppState>>) -> Json<VncStatus> {
    let port = state.config.vnc_port;
    let running = is_vnc_port_open(port).await;
    Json(VncStatus { running, port })
}

pub async fn vnc_start(State(state): State<Arc<AppState>>) -> Result<Json<VncStatus>, AppError> {
    let port = state.config.vnc_port;
    if is_vnc_port_open(port).await {
        return Ok(Json(VncStatus {
            running: true,
            port,
        }));
    }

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
        cmd.args([
            "--render-cursor",
            "--max-fps=30",
            "127.0.0.1",
            &port.to_string(),
        ])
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
        info!("spawned wayvnc on 127.0.0.1:{port} (WAYLAND_DISPLAY={wayland_display})");
    }
    drop(guard);

    // Wait briefly for wayvnc socket to listen
    for _ in 0..20 {
        if is_vnc_port_open(port).await {
            return Ok(Json(VncStatus {
                running: true,
                port,
            }));
        }
        tokio::time::sleep(Duration::from_millis(120)).await;
    }

    Err(AppError::Internal(
        "wayvnc sudah dijalankan tapi port VNC belum merespons".to_owned(),
    ))
}

pub async fn vnc_stop(State(state): State<Arc<AppState>>) -> Result<Json<VncStatus>, AppError> {
    let mut guard = state.vnc_child.lock().await;
    if let Some(mut child) = guard.take() {
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
    drop(guard);

    // Also stop any stray wayvnc process owned by current user on this port
    let _ = Command::new("pkill").args(["-x", "wayvnc"]).status().await;

    Ok(Json(VncStatus {
        running: false,
        port: state.config.vnc_port,
    }))
}

pub async fn ws_vnc(
    State(state): State<Arc<AppState>>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    ws.protocols(["binary"])
        .on_upgrade(move |socket| bridge_vnc(socket, state))
}

async fn bridge_vnc(socket: WebSocket, state: Arc<AppState>) {
    let port = state.config.vnc_port;
    let stream = match TcpStream::connect(("127.0.0.1", port)).await {
        Ok(s) => s,
        Err(e) => {
            warn!("failed connecting VNC bridge to 127.0.0.1:{port}: {e}");
            return;
        }
    };
    let _ = stream.set_nodelay(true);

    let (mut tcp_read, mut tcp_write) = stream.into_split();
    let (mut ws_tx, mut ws_rx) = socket.split();
    let shutdown = state.shutdown.clone();

    let mut tcp_buf = vec![0u8; 32 * 1024];

    loop {
        tokio::select! {
            _ = shutdown.cancelled() => break,
            res = tcp_read.read(&mut tcp_buf) => {
                match res {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let frame = Bytes::copy_from_slice(&tcp_buf[..n]);
                        if ws_tx.send(Message::Binary(frame)).await.is_err() {
                            break;
                        }
                    }
                }
            }
            maybe_msg = ws_rx.next() => {
                match maybe_msg {
                    Some(Ok(Message::Binary(data))) => {
                        if tcp_write.write_all(&data).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }
}
