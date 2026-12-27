use axum::{
    extract::{
        Query, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    response::IntoResponse,
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::{process::Stdio, sync::Arc, time::Duration};
use tokio::{io::AsyncWriteExt, process::Command};
use tracing::{info, warn};

use crate::{env_detect::detect_wayland_env, routes::hypr::trigger_voice_hotkey, state::AppState};

#[derive(Debug, Deserialize)]
pub struct MicWsQuery {
    pub trigger_agy: Option<u8>,
}

pub async fn ws_mic(
    State(state): State<Arc<AppState>>,
    Query(query): Query<MicWsQuery>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    let trigger_agy = query.trigger_agy.unwrap_or(1) != 0;
    ws.on_upgrade(move |socket| handle_virtual_mic(socket, state, trigger_agy))
}

async fn run_audio_cmd(prog: &str, args: &[&str]) -> Option<String> {
    let wenv = detect_wayland_env();
    let out = Command::new(prog)
        .args(args)
        .env("XDG_RUNTIME_DIR", &wenv.xdg_runtime_dir)
        .output()
        .await
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

async fn unload_stale_modules() {
    if let Some(list) = run_audio_cmd("pactl", &["list", "short", "modules"]).await {
        for line in list.lines() {
            if line.contains("kuroko_mic")
                && let Some(id) = line.split_whitespace().next()
            {
                let _ = run_audio_cmd("pactl", &["unload-module", id]).await;
            }
        }
    }
}

fn peak_i16_le(bytes: &[u8]) -> i32 {
    let mut peak = 0i32;
    for chunk in bytes.chunks_exact(2) {
        let sample = i16::from_le_bytes([chunk[0], chunk[1]]) as i32;
        let mag = sample.abs();
        if mag > peak {
            peak = mag;
        }
    }
    peak
}

async fn handle_virtual_mic(socket: WebSocket, state: Arc<AppState>, trigger_agy: bool) {
    let wenv = detect_wayland_env();

    let raw_default = run_audio_cmd("pactl", &["get-default-source"]).await;
    let prev_source = raw_default.filter(|s| !s.is_empty() && !s.contains("kuroko_mic"));

    unload_stale_modules().await;

    let mod_id = match run_audio_cmd(
        "pactl",
        &[
            "load-module",
            "module-null-sink",
            "media.class=Audio/Source/Virtual",
            "sink_name=kuroko_mic",
            "channel_map=mono",
            "source_properties=device.description=Kuroko_Phone_Mic",
        ],
    )
    .await
    .filter(|s| !s.is_empty())
    {
        Some(id) => id,
        None => {
            warn!("failed creating PipeWire Audio/Source/Virtual node");
            return;
        }
    };

    let _ = run_audio_cmd("pactl", &["set-default-source", "kuroko_mic"]).await;

    let mut player = match Command::new("pw-cat")
        .args([
            "--playback",
            "--raw",
            "--rate",
            "16000",
            "--channels",
            "1",
            "--format",
            "s16",
            "--properties",
            "node.name=kuroko_feed node.autoconnect=false",
            "-",
        ])
        .env("XDG_RUNTIME_DIR", &wenv.xdg_runtime_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            warn!("failed spawning pw-cat: {e}");
            cleanup_virtual_mic(&mod_id, prev_source.as_deref()).await;
            return;
        }
    };

    let mut stdin = player.stdin.take();

    if let Some(ref mut w) = stdin {
        let _ = w.write_all(&[0u8; 3200]).await;
        let _ = w.flush().await;
    }

    let mut linked = false;
    for _ in 0..10 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        if run_audio_cmd("pw-link", &["kuroko_feed:output_MONO", "kuroko_mic:input_MONO"])
            .await
            .is_some()
        {
            linked = true;
            break;
        }
    }

    if !linked {
        warn!("pw-link kuroko_feed -> kuroko_mic failed");
        drop(stdin);
        let _ = player.kill().await;
        cleanup_virtual_mic(&mod_id, prev_source.as_deref()).await;
        return;
    }

    let (mut ws_tx, mut ws_rx) = socket.split();
    let shutdown = state.shutdown.clone();
    let custom_hook = state.config.voice_trigger_cmd.as_deref();

    if trigger_agy {
        tokio::time::sleep(Duration::from_millis(80)).await;
        trigger_voice_hotkey(custom_hook, None).await;
        info!("virtual mic linked & active + triggered voice hotkey");
    }

    let _ = ws_tx
        .send(Message::Text(r#"{"status":"recording"}"#.into()))
        .await;

    let mut voice_stopped = false;
    let mut total_bytes: usize = 0;
    let mut max_peak: i32 = 0;

    loop {
        tokio::select! {
            _ = shutdown.cancelled() => break,
            maybe_msg = ws_rx.next() => {
                match maybe_msg {
                    Some(Ok(Message::Binary(pcm))) => {
                        total_bytes += pcm.len();
                        max_peak = max_peak.max(peak_i16_le(&pcm));
                        if let Some(ref mut w) = stdin
                            && w.write_all(&pcm).await.is_err()
                        {
                            break;
                        }
                    }
                    Some(Ok(Message::Text(txt))) => {
                        if txt.trim() == "stop" {
                            if trigger_agy && !voice_stopped {
                                voice_stopped = true;
                                tokio::time::sleep(Duration::from_millis(200)).await;
                                trigger_voice_hotkey(custom_hook, None).await;
                                tokio::time::sleep(Duration::from_millis(320)).await;
                            }
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }

    if trigger_agy && !voice_stopped {
        trigger_voice_hotkey(custom_hook, None).await;
        tokio::time::sleep(Duration::from_millis(280)).await;
    }

    let _ = ws_tx.send(Message::Close(None)).await;
    drop(stdin);
    let _ = player.kill().await;
    let _ = player.wait().await;
    cleanup_virtual_mic(&mod_id, prev_source.as_deref()).await;
    info!(
        "virtual mic stopped (bytes={total_bytes}, peak={max_peak}) and default source restored"
    );
}

async fn cleanup_virtual_mic(mod_id: &str, prev_source: Option<&str>) {
    if let Some(prev) = prev_source
        && !prev.is_empty()
    {
        let _ = run_audio_cmd("pactl", &["set-default-source", prev]).await;
    }
    let _ = run_audio_cmd("pactl", &["unload-module", mod_id]).await;
}
