use axum::{
    extract::{
        Query, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    response::IntoResponse,
};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::{process::Stdio, sync::Arc, time::Duration};
use tokio::{io::AsyncWriteExt, process::Command};
use tokio_util::sync::CancellationToken;
use tracing::{info, warn};

use crate::{
    env_detect::detect_wayland_env,
    routes::hypr::{find_virtual_monitor, read_monitors, resolve_target_window, trigger_voice_hotkey},
    state::AppState,
};

const MIC_SINK_NAME: &str = "kuroko_mic";
const MIC_FEED_NAME: &str = "kuroko_feed";
const WS_MIC_PING_INTERVAL: Duration = Duration::from_secs(15);
const WS_MIC_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const CMD_TIMEOUT: Duration = Duration::from_secs(4);

#[derive(Debug, Deserialize)]
pub struct MicWsQuery {
    pub trigger_agy: Option<u8>,
}

pub async fn ws_mic(
    State(state): State<Arc<AppState>>,
    Query(query): Query<MicWsQuery>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    let trigger_agy = query.trigger_agy.unwrap_or(0) != 0;
    ws.max_message_size(256 * 1024)
        .on_upgrade(move |socket| handle_virtual_mic(socket, state, trigger_agy))
}

async fn run_audio_cmd(prog: &str, args: &[&str]) -> Option<String> {
    let wenv = detect_wayland_env();
    let out = tokio::time::timeout(
        CMD_TIMEOUT,
        Command::new(prog)
            .args(args)
            .env("XDG_RUNTIME_DIR", &wenv.xdg_runtime_dir)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

fn line_matches_module_token(line: &str, token: &str) -> bool {
    line.split_whitespace().any(|part| part == token)
}

async fn unload_stale_modules() {
    let target_token = format!("sink_name={MIC_SINK_NAME}");
    if let Some(list) = run_audio_cmd("pactl", &["list", "short", "modules"]).await {
        for line in list.lines() {
            if line_matches_module_token(line, &target_token)
                && let Some(id) = line.split_whitespace().next()
                && id.chars().all(|c| c.is_ascii_digit())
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

pub async fn cleanup_virtual_mic_pub(prev_source: Option<&str>) {
    if let Some(prev) = prev_source
        && !prev.is_empty()
        && prev != MIC_SINK_NAME
    {
        let _ = run_audio_cmd("pactl", &["set-default-source", prev]).await;
    }
    unload_stale_modules().await;
}

async fn cleanup_if_latest(state: &AppState, my_id: u64, mod_id: &str, prev_source: Option<&str>) {
    let _m = state.mic_lock.lock().await;
    let is_latest = {
        let mut slot = state.mic_cancel.lock().await;
        if matches!(slot.as_ref(), Some((id, _)) if *id == my_id) {
            slot.take();
            true
        } else {
            false
        }
    };
    if is_latest {
        if let Some(prev) = prev_source
            && !prev.is_empty()
            && prev != MIC_SINK_NAME
        {
            let _ = run_audio_cmd("pactl", &["set-default-source", prev]).await;
        }
        let _ = run_audio_cmd("pactl", &["unload-module", mod_id]).await;
        *state.mic_prev_source.lock().await = None;
    }
}

async fn handle_virtual_mic(mut socket: WebSocket, state: Arc<AppState>, trigger_agy: bool) {
    let my_cancel = CancellationToken::new();
    let my_id = {
        let mut slot = state.mic_cancel.lock().await;
        let next_id = slot.as_ref().map(|(id, _)| id + 1).unwrap_or(1);
        if let Some((_, prev)) = slot.replace((next_id, my_cancel.clone())) {
            prev.cancel();
        }
        next_id
    };

    let (mod_id, prev_source) = {
        let _m = state.mic_lock.lock().await;
        if my_cancel.is_cancelled() || state.shutdown.is_cancelled() {
            return;
        }

        let stored_prev = state.mic_prev_source.lock().await.clone();
        let raw_default = run_audio_cmd("pactl", &["get-default-source"]).await;
        let prev_source = stored_prev
            .filter(|s| !s.is_empty() && s != MIC_SINK_NAME)
            .or_else(|| raw_default.filter(|s| !s.is_empty() && s != MIC_SINK_NAME));

        unload_stale_modules().await;

        let Some(mod_id) = run_audio_cmd(
            "pactl",
            &[
                "load-module",
                "module-null-sink",
                "media.class=Audio/Source/Virtual",
                &format!("sink_name={MIC_SINK_NAME}"),
                "channel_map=mono",
                "source_properties=device.description=Kuroko_Phone_Mic",
            ],
        )
        .await
        .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit())) else {
            warn!("failed creating PipeWire Audio/Source/Virtual node");
            let mut slot = state.mic_cancel.lock().await;
            if matches!(slot.as_ref(), Some((id, _)) if *id == my_id) {
                slot.take();
            }
            let _ = tokio::time::timeout(
                Duration::from_millis(400),
                socket.send(Message::Text(r#"{"error":"Gagal membuat mic virtual PipeWire"}"#.into())),
            )
            .await;
            return;
        };

        let _ = run_audio_cmd("pactl", &["set-default-source", MIC_SINK_NAME]).await;
        *state.mic_prev_source.lock().await = prev_source.clone();
        (mod_id, prev_source)
    };

    let wenv = detect_wayland_env();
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
            &format!("node.name={MIC_FEED_NAME} node.autoconnect=false"),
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
            cleanup_if_latest(&state, my_id, &mod_id, prev_source.as_deref()).await;
            return;
        }
    };

    let mut stdin = player.stdin.take();
    if let Some(ref mut w) = stdin {
        let _ = tokio::time::timeout(Duration::from_millis(500), w.write_all(&[0u8; 3200])).await;
        let _ = tokio::time::timeout(Duration::from_millis(300), w.flush()).await;
    }

    let mut linked = false;
    for _ in 0..10 {
        if my_cancel.is_cancelled() || state.shutdown.is_cancelled() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        if run_audio_cmd(
            "pw-link",
            &[
                &format!("{MIC_FEED_NAME}:output_MONO"),
                &format!("{MIC_SINK_NAME}:input_MONO"),
            ],
        )
        .await
        .is_some()
        {
            linked = true;
            break;
        }
    }

    if !linked || my_cancel.is_cancelled() || state.shutdown.is_cancelled() {
        if !linked {
            warn!("pw-link {MIC_FEED_NAME} -> {MIC_SINK_NAME} failed");
        }
        drop(stdin);
        let _ = player.kill().await;
        let _ = player.wait().await;
        cleanup_if_latest(&state, my_id, &mod_id, prev_source.as_deref()).await;
        return;
    }

    let (mut ws_tx, mut ws_rx) = socket.split();
    if !matches!(
        tokio::time::timeout(
            Duration::from_secs(2),
            ws_tx.send(Message::Text(r#"{"status":"recording"}"#.into())),
        )
        .await,
        Ok(Ok(()))
    ) {
        drop(stdin);
        let _ = player.kill().await;
        let _ = player.wait().await;
        cleanup_if_latest(&state, my_id, &mod_id, prev_source.as_deref()).await;
        return;
    }

    let custom_hook = state.config.voice_trigger_cmd.as_deref();
    let target_addr = {
        let monitors = read_monitors().await;
        if find_virtual_monitor(&monitors).is_some() {
            resolve_target_window(find_virtual_monitor(&monitors))
                .await
                .map(|w| w.address)
        } else {
            None
        }
    };

    if trigger_agy {
        tokio::time::sleep(Duration::from_millis(80)).await;
        trigger_voice_hotkey(custom_hook, target_addr.as_deref()).await;
        info!("virtual mic linked & active + triggered voice hotkey");
    }

    let shutdown = state.shutdown.clone();
    let mut ping_iv = tokio::time::interval(WS_MIC_PING_INTERVAL);
    ping_iv.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    ping_iv.tick().await;
    let mut last_client_rx = tokio::time::Instant::now();

    let mut voice_stopped = false;
    let mut clean_stop = false;
    let mut total_bytes: usize = 0;
    let mut max_peak: i32 = 0;
    let mut odd_byte: Option<u8> = None;

    loop {
        tokio::select! {
            _ = shutdown.cancelled() => break,
            _ = my_cancel.cancelled() => break,
            _ = ping_iv.tick() => {
                if last_client_rx.elapsed() > WS_MIC_IDLE_TIMEOUT {
                    warn!("virtual mic client idle timeout");
                    break;
                }
                if !matches!(
                    tokio::time::timeout(
                        Duration::from_secs(5),
                        ws_tx.send(Message::Ping(Bytes::from_static(b"m"))),
                    ).await,
                    Ok(Ok(()))
                ) {
                    break;
                }
            }
            maybe_msg = ws_rx.next() => {
                match maybe_msg {
                    Some(Ok(Message::Binary(pcm))) => {
                        last_client_rx = tokio::time::Instant::now();
                        let mut aligned = Vec::with_capacity(pcm.len() + usize::from(odd_byte.is_some()));
                        if let Some(b) = odd_byte.take() {
                            aligned.push(b);
                        }
                        aligned.extend_from_slice(&pcm);
                        if aligned.len() % 2 == 1 {
                            odd_byte = aligned.pop();
                        }
                        if aligned.is_empty() {
                            continue;
                        }
                        total_bytes = total_bytes.saturating_add(aligned.len());
                        max_peak = max_peak.max(peak_i16_le(&aligned));
                        if let Some(ref mut w) = stdin
                            && !matches!(
                                tokio::time::timeout(Duration::from_millis(500), w.write_all(&aligned)).await,
                                Ok(Ok(()))
                            )
                        {
                            break;
                        }
                    }
                    Some(Ok(Message::Text(txt))) => {
                        last_client_rx = tokio::time::Instant::now();
                        if txt.trim() == "stop" {
                            clean_stop = true;
                            if trigger_agy && !voice_stopped {
                                voice_stopped = true;
                                tokio::time::sleep(Duration::from_millis(200)).await;
                                trigger_voice_hotkey(custom_hook, target_addr.as_deref()).await;
                                tokio::time::sleep(Duration::from_millis(320)).await;
                            }
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) | Some(Ok(Message::Ping(_))) => {
                        last_client_rx = tokio::time::Instant::now();
                    }
                    Some(Ok(Message::Close(_))) => {
                        clean_stop = true;
                        break;
                    }
                    None | Some(Err(_)) => break,
                }
            }
        }
    }

    // Only toggle voice hotkey off on explicit/normal stop — never spray F5 on shutdown or dropped Wi-Fi.
    if trigger_agy && clean_stop && !voice_stopped {
        trigger_voice_hotkey(custom_hook, target_addr.as_deref()).await;
        tokio::time::sleep(Duration::from_millis(280)).await;
    }

    let _ = tokio::time::timeout(Duration::from_millis(200), ws_tx.send(Message::Close(None))).await;
    drop(stdin);
    let _ = player.kill().await;
    let _ = player.wait().await;
    cleanup_if_latest(&state, my_id, &mod_id, prev_source.as_deref()).await;
    info!(
        "virtual mic stopped (bytes={total_bytes}, peak={max_peak}) and default source restored"
    );
}
