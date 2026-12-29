use axum::{
    Json,
    extract::{
        Query, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    response::IntoResponse,
};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::{
    ffi::{c_int, c_uchar},
    process::Stdio,
    sync::Arc,
    time::Duration,
};
use tokio::{io::AsyncReadExt, process::Command};
use tokio_util::sync::CancellationToken;
use tracing::{info, warn};

use crate::{
    env_detect::detect_wayland_env,
    state::{AppState, AudioCodecMode, AudioOutputMode, AudioRuntimeInfo},
};

const PHONE_SINK_NAME: &str = "kuroko_phone_out";
const OPUS_OK: c_int = 0;
const OPUS_APPLICATION_RESTRICTED_LOWDELAY: c_int = 2051;
const OPUS_SET_BITRATE_REQUEST: c_int = 4002;
const OPUS_SET_COMPLEXITY_REQUEST: c_int = 4010;
const OPUS_SET_SIGNAL_REQUEST: c_int = 4024;
const OPUS_SIGNAL_MUSIC: c_int = 3002;

const FRAME_MS: u32 = 20;
const OPUS_BITRATE_BPS: c_int = 96_000;
const PKT_OPUS: u8 = 0x01;
const PKT_PCM_S16: u8 = 0x02;
const WS_AUDIO_PING_INTERVAL: Duration = Duration::from_secs(15);
const WS_AUDIO_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const CMD_TIMEOUT: Duration = Duration::from_secs(4);

#[repr(C)]
struct OpusEncoderRaw {
    _private: [u8; 0],
}

#[link(name = "opus")]
unsafe extern "C" {
    fn opus_encoder_create(
        fs: i32,
        channels: c_int,
        application: c_int,
        error: *mut c_int,
    ) -> *mut OpusEncoderRaw;
    fn opus_encode_float(
        st: *mut OpusEncoderRaw,
        pcm: *const f32,
        frame_size: c_int,
        data: *mut c_uchar,
        max_data_bytes: i32,
    ) -> i32;
    fn opus_encoder_ctl(st: *mut OpusEncoderRaw, request: c_int, ...) -> c_int;
    fn opus_encoder_destroy(st: *mut OpusEncoderRaw);
}

struct OpusEncoder {
    ptr: *mut OpusEncoderRaw,
    channels: usize,
}

// SAFETY: An OpusEncoder instance is exclusively owned by one task/thread and carries no global mutable state.
unsafe impl Send for OpusEncoder {}

impl OpusEncoder {
    fn new(sample_rate: i32, channels: c_int, bitrate_bps: c_int) -> Result<Self, String> {
        if channels <= 0 || channels > 2 {
            return Err(format!("unsupported channel count: {channels}"));
        }
        let mut err: c_int = 0;
        let ptr = unsafe {
            opus_encoder_create(
                sample_rate,
                channels,
                OPUS_APPLICATION_RESTRICTED_LOWDELAY,
                &mut err,
            )
        };
        if ptr.is_null() {
            return Err(format!("opus_encoder_create failed (code {err})"));
        }
        if err != OPUS_OK {
            unsafe { opus_encoder_destroy(ptr) };
            return Err(format!("opus_encoder_create returned error {err}"));
        }
        unsafe {
            if opus_encoder_ctl(ptr, OPUS_SET_BITRATE_REQUEST, bitrate_bps) != OPUS_OK {
                warn!("opus_encoder_ctl SET_BITRATE failed");
            }
            if opus_encoder_ctl(ptr, OPUS_SET_COMPLEXITY_REQUEST, 5 as c_int) != OPUS_OK {
                warn!("opus_encoder_ctl SET_COMPLEXITY failed");
            }
            if opus_encoder_ctl(ptr, OPUS_SET_SIGNAL_REQUEST, OPUS_SIGNAL_MUSIC) != OPUS_OK {
                warn!("opus_encoder_ctl SET_SIGNAL failed");
            }
        }
        Ok(Self {
            ptr,
            channels: channels as usize,
        })
    }

    fn encode_float(&mut self, pcm: &[f32], frame_size: c_int, out: &mut [u8]) -> Result<usize, String> {
        if frame_size <= 0 {
            return Err("invalid opus frame_size".to_owned());
        }
        let needed = (frame_size as usize)
            .checked_mul(self.channels)
            .ok_or_else(|| "opus pcm length overflow".to_owned())?;
        if pcm.len() < needed {
            return Err("opus pcm buffer shorter than frame_size * channels".to_owned());
        }
        let max_bytes =
            i32::try_from(out.len()).map_err(|_| "opus output buffer exceeds i32::MAX".to_owned())?;
        let n = unsafe {
            opus_encode_float(
                self.ptr,
                pcm.as_ptr(),
                frame_size,
                out.as_mut_ptr(),
                max_bytes,
            )
        };
        if n < 0 || (n as usize) > out.len() {
            return Err(format!("opus_encode_float failed (code {n})"));
        }
        Ok(n as usize)
    }
}

impl Drop for OpusEncoder {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe {
                opus_encoder_destroy(self.ptr);
            }
            self.ptr = std::ptr::null_mut();
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct AudioWsQuery {
    pub mode: Option<String>,
    pub codec: Option<String>,
}

fn parse_mode(raw: Option<&str>) -> AudioOutputMode {
    match raw.unwrap_or("phone").trim().to_lowercase().as_str() {
        "both" => AudioOutputMode::Both,
        "laptop" => AudioOutputMode::Laptop,
        _ => AudioOutputMode::Phone,
    }
}

fn parse_codec(raw: Option<&str>) -> AudioCodecMode {
    match raw.unwrap_or("opus").trim().to_lowercase().as_str() {
        "pcm48" => AudioCodecMode::Pcm48,
        "pcm24" => AudioCodecMode::Pcm24,
        _ => AudioCodecMode::Opus,
    }
}

fn codec_params(codec: AudioCodecMode) -> (u32, u8, u32, &'static str) {
    match codec {
        AudioCodecMode::Opus => (48_000, 2, (OPUS_BITRATE_BPS / 1000) as u32, "opus"),
        AudioCodecMode::Pcm48 => (48_000, 2, 1536, "pcm48"),
        AudioCodecMode::Pcm24 => (24_000, 1, 384, "pcm24"),
    }
}

fn f32_to_i16_le(sample: f32) -> i16 {
    if !sample.is_finite() {
        return 0;
    }
    let clamped = sample.clamp(-1.0, 1.0);
    (clamped * 32_767.0).round() as i16
}

fn encode_packet(pkt_type: u8, seq: u32, payload: &[u8]) -> Bytes {
    let mut buf = Vec::with_capacity(5 + payload.len());
    buf.push(pkt_type);
    buf.extend_from_slice(&seq.to_le_bytes());
    buf.extend_from_slice(payload);
    Bytes::from(buf)
}

fn build_pw_cat_args(target_sink: &str, sample_rate: u32, channels: u8) -> Vec<String> {
    let clean_target = target_sink.strip_suffix(".monitor").unwrap_or(target_sink);
    vec![
        "--record".to_owned(),
        "--raw".to_owned(),
        format!("--target={clean_target}"),
        "--properties".to_owned(),
        "stream.capture.sink=true".to_owned(),
        "--rate".to_owned(),
        sample_rate.to_string(),
        "--channels".to_owned(),
        channels.to_string(),
        "--format".to_owned(),
        "f32".to_owned(),
        "--latency".to_owned(),
        format!("{FRAME_MS}ms"),
        "-".to_owned(),
    ]
}

async fn run_pactl(args: &[&str]) -> Option<String> {
    let wenv = detect_wayland_env();
    let out = tokio::time::timeout(
        CMD_TIMEOUT,
        Command::new("pactl")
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

async fn list_sinks() -> Vec<(String, String)> {
    run_pactl(&["list", "short", "sinks"])
        .await
        .unwrap_or_default()
        .lines()
        .filter_map(|line| {
            let mut cols = line.split('\t');
            let id = cols.next()?.trim().to_owned();
            let name = cols.next()?.trim().to_owned();
            if id.is_empty() || name.is_empty() {
                None
            } else {
                Some((id, name))
            }
        })
        .collect()
}

async fn list_sink_inputs() -> Vec<(String, String)> {
    run_pactl(&["list", "short", "sink-inputs"])
        .await
        .unwrap_or_default()
        .lines()
        .filter_map(|line| {
            let mut cols = line.split('\t');
            let id = cols.next()?.trim().to_owned();
            let sink_id = cols.next()?.trim().to_owned();
            if id.is_empty() || sink_id.is_empty() {
                None
            } else {
                Some((id, sink_id))
            }
        })
        .collect()
}

async fn unload_stale_phone_sinks() {
    let token = format!("sink_name={PHONE_SINK_NAME}");
    if let Some(list) = run_pactl(&["list", "short", "modules"]).await {
        for line in list.lines() {
            if line.split_whitespace().any(|p| p == token)
                && let Some(id) = line.split_whitespace().next()
                && id.chars().all(|c| c.is_ascii_digit())
            {
                let _ = run_pactl(&["unload-module", id]).await;
            }
        }
    }
}

fn pick_restore_sink(
    sinks: &[(String, String)],
    preferred_sink: Option<&str>,
) -> Option<String> {
    if let Some(pref) = preferred_sink
        && !pref.is_empty()
        && pref != PHONE_SINK_NAME
        && sinks.iter().any(|(_, name)| name == pref)
    {
        return Some(pref.to_owned());
    }
    sinks
        .iter()
        .find(|(_, name)| name != PHONE_SINK_NAME && name.starts_with("bluez_output."))
        .or_else(|| sinks.iter().find(|(_, name)| name != PHONE_SINK_NAME))
        .map(|(_, name)| name.clone())
}

/// Restore the laptop's previous physical/Bluetooth default sink, move streams off `kuroko_phone_out`,
/// and unload any `kuroko_phone_out` virtual sink module.
pub async fn restore_audio_routing(preferred_sink: Option<&str>) {
    let sinks = list_sinks().await;
    let phone_sink_id = sinks
        .iter()
        .find(|(_, name)| name == PHONE_SINK_NAME)
        .map(|(id, _)| id.clone());
    let cur_default = run_pactl(&["get-default-sink"]).await;
    let default_is_phone = cur_default.as_deref() == Some(PHONE_SINK_NAME);

    // Never stomp on the user's active Bluetooth/speaker sink unless our virtual sink is actually active
    if phone_sink_id.is_none() && !default_is_phone {
        unload_stale_phone_sinks().await;
        return;
    }

    if let Some(target) = pick_restore_sink(&sinks, preferred_sink) {
        let _ = run_pactl(&["set-default-sink", &target]).await;
        if let Some(ps_id) = &phone_sink_id {
            for (input_id, sink_id) in list_sink_inputs().await {
                if &sink_id == ps_id {
                    let _ = run_pactl(&["move-sink-input", &input_id, &target]).await;
                }
            }
        }
    }

    unload_stale_phone_sinks().await;
}

async fn setup_phone_sink() -> Result<(String, String), String> {
    let cur_default = run_pactl(&["get-default-sink"])
        .await
        .filter(|s| !s.is_empty() && s != PHONE_SINK_NAME);
    let sinks_before = list_sinks().await;
    let prev_sink = cur_default
        .or_else(|| {
            sinks_before
                .iter()
                .find(|(_, name)| name != PHONE_SINK_NAME)
                .map(|(_, name)| name.clone())
        })
        .ok_or_else(|| "Tidak ada output audio laptop aktif".to_owned())?;

    let inputs_before = list_sink_inputs().await;
    unload_stale_phone_sinks().await;

    let mod_id = run_pactl(&[
        "load-module",
        "module-null-sink",
        &format!("sink_name={PHONE_SINK_NAME}"),
        "sink_properties=device.description=Kuroko_Phone_Audio",
    ])
    .await
    .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit()))
    .ok_or_else(|| "Gagal membuat virtual output PipeWire".to_owned())?;

    let _ = run_pactl(&["set-sink-mute", PHONE_SINK_NAME, "0"]).await;
    let _ = run_pactl(&["set-sink-volume", PHONE_SINK_NAME, "100%"]).await;
    if run_pactl(&["set-default-sink", PHONE_SINK_NAME])
        .await
        .is_none()
    {
        let _ = run_pactl(&["unload-module", &mod_id]).await;
        return Err("Gagal mengarahkan default audio sink ke HP".to_owned());
    }

    for (input_id, _) in inputs_before {
        let _ = run_pactl(&["move-sink-input", &input_id, PHONE_SINK_NAME]).await;
    }

    Ok((prev_sink, mod_id))
}

async fn cleanup_if_latest(
    state: &AppState,
    my_id: u64,
    owns_phone_sink: bool,
    prev_sink: Option<&str>,
) {
    let _guard = state.audio_lock.lock().await;
    let is_latest = {
        let mut slot = state.audio_cancel.lock().await;
        if matches!(slot.as_ref(), Some((id, _)) if *id == my_id) {
            slot.take();
            true
        } else {
            false
        }
    };
    if is_latest {
        if owns_phone_sink {
            restore_audio_routing(prev_sink).await;
        }
        *state.audio_runtime.write().await = AudioRuntimeInfo::default();
    }
}

pub async fn get_status(State(state): State<Arc<AppState>>) -> Json<AudioRuntimeInfo> {
    Json(state.audio_runtime.read().await.clone())
}

pub async fn stop_audio(State(state): State<Arc<AppState>>) -> Json<AudioRuntimeInfo> {
    if let Some((_, cancel)) = state.audio_cancel.lock().await.take() {
        cancel.cancel();
    }
    let _guard = state.audio_lock.lock().await;
    let prev = state.audio_runtime.read().await.prev_sink.clone();
    restore_audio_routing(prev.as_deref()).await;
    let mut info = state.audio_runtime.write().await;
    *info = AudioRuntimeInfo::default();
    Json(info.clone())
}

pub async fn ws_audio(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AudioWsQuery>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    let mode = parse_mode(query.mode.as_deref());
    let codec = parse_codec(query.codec.as_deref());
    ws.on_upgrade(move |socket| handle_audio_stream(socket, state, mode, codec))
}

async fn send_json_error(socket: &mut WebSocket, msg: &str) {
    let payload = serde_json::json!({ "error": msg }).to_string();
    let _ = tokio::time::timeout(
        Duration::from_millis(500),
        socket.send(Message::Text(payload.into())),
    )
    .await;
}

async fn handle_audio_stream(
    mut socket: WebSocket,
    state: Arc<AppState>,
    mode: AudioOutputMode,
    codec: AudioCodecMode,
) {
    if mode == AudioOutputMode::Laptop {
        let _ = stop_audio(State(state)).await;
        let _ = tokio::time::timeout(
            Duration::from_millis(200),
            socket.send(Message::Close(None)),
        )
        .await;
        return;
    }

    // Assign sequence ID strictly inside audio_cancel lock so older tasks can never cancel newer ones.
    let my_cancel = CancellationToken::new();
    let my_id = {
        let mut slot = state.audio_cancel.lock().await;
        let mut seq_guard = state.audio_seq_inner.lock().await;
        let id = *seq_guard;
        *seq_guard = id.saturating_add(1);
        if let Some((_, prev)) = slot.replace((id, my_cancel.clone())) {
            prev.cancel();
        }
        id
    };

    // Set up PipeWire routing atomically under audio_lock and publish prev_sink BEFORE releasing the lock.
    let (capture_target, prev_sink, owns_phone_sink) = {
        let _guard = state.audio_lock.lock().await;
        if my_cancel.is_cancelled() || state.shutdown.is_cancelled() {
            return;
        }
        let old_prev = state.audio_runtime.read().await.prev_sink.clone();
        restore_audio_routing(old_prev.as_deref()).await;

        if mode == AudioOutputMode::Phone {
            match setup_phone_sink().await {
                Ok((prev, _mod_id)) => {
                    {
                        let mut rt = state.audio_runtime.write().await;
                        rt.prev_sink = Some(prev.clone());
                        rt.mode = mode;
                    }
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(60)) => {}
                        _ = my_cancel.cancelled() => {
                            restore_audio_routing(Some(&prev)).await;
                            let mut slot = state.audio_cancel.lock().await;
                            if matches!(slot.as_ref(), Some((id, _)) if *id == my_id) {
                                slot.take();
                            }
                            *state.audio_runtime.write().await = AudioRuntimeInfo::default();
                            return;
                        }
                        _ = state.shutdown.cancelled() => {
                            restore_audio_routing(Some(&prev)).await;
                            return;
                        }
                    }
                    (PHONE_SINK_NAME.to_owned(), Some(prev), true)
                }
                Err(err) => {
                    warn!("failed setting up phone audio sink: {err}");
                    let mut slot = state.audio_cancel.lock().await;
                    if matches!(slot.as_ref(), Some((id, _)) if *id == my_id) {
                        slot.take();
                        *state.audio_runtime.write().await = AudioRuntimeInfo::default();
                    }
                    drop(slot);
                    send_json_error(&mut socket, &err).await;
                    return;
                }
            }
        } else {
            let cur_sink = run_pactl(&["get-default-sink"])
                .await
                .filter(|s| !s.is_empty() && s != PHONE_SINK_NAME)
                .unwrap_or_default();
            if cur_sink.is_empty() {
                let mut slot = state.audio_cancel.lock().await;
                if matches!(slot.as_ref(), Some((id, _)) if *id == my_id) {
                    slot.take();
                    *state.audio_runtime.write().await = AudioRuntimeInfo::default();
                }
                drop(slot);
                send_json_error(&mut socket, "Tidak ada output audio laptop aktif").await;
                return;
            }
            {
                let mut rt = state.audio_runtime.write().await;
                rt.prev_sink = Some(cur_sink.clone());
                rt.mode = mode;
            }
            (cur_sink.clone(), Some(cur_sink), false)
        }
    };

    if my_cancel.is_cancelled() || state.shutdown.is_cancelled() {
        cleanup_if_latest(&state, my_id, owns_phone_sink, prev_sink.as_deref()).await;
        return;
    }

    let (sample_rate, channels, bitrate_kbps, codec_name) = codec_params(codec);
    let mut opus_enc = if codec == AudioCodecMode::Opus {
        match OpusEncoder::new(sample_rate as i32, channels as c_int, OPUS_BITRATE_BPS) {
            Ok(enc) => Some(enc),
            Err(err) => {
                warn!("Opus init failed ({err}); falling back to PCM 24kHz mono");
                None
            }
        }
    } else {
        None
    };

    let (actual_codec, actual_sr, actual_ch, actual_kbps, actual_codec_name) =
        if codec == AudioCodecMode::Opus && opus_enc.is_none() {
            let (sr, ch, kbps, nm) = codec_params(AudioCodecMode::Pcm24);
            (AudioCodecMode::Pcm24, sr, ch, kbps, nm)
        } else {
            (codec, sample_rate, channels, bitrate_kbps, codec_name)
        };

    let wenv = detect_wayland_env();
    let pw_args = build_pw_cat_args(&capture_target, actual_sr, actual_ch);
    let mut rec = match Command::new("pw-cat")
        .args(&pw_args)
        .env("XDG_RUNTIME_DIR", &wenv.xdg_runtime_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(c) => c,
        Err(err) => {
            warn!("failed spawning pw-cat for audio out: {err}");
            cleanup_if_latest(&state, my_id, owns_phone_sink, prev_sink.as_deref()).await;
            send_json_error(&mut socket, &format!("pw-cat error: {err}")).await;
            return;
        }
    };

    let Some(mut stdout) = rec.stdout.take() else {
        let _ = rec.kill().await;
        let _ = rec.wait().await;
        cleanup_if_latest(&state, my_id, owns_phone_sink, prev_sink.as_deref()).await;
        return;
    };

    {
        let _guard = state.audio_lock.lock().await;
        let still_current = {
            let slot = state.audio_cancel.lock().await;
            matches!(slot.as_ref(), Some((id, _)) if *id == my_id)
        };
        if !still_current || my_cancel.is_cancelled() || state.shutdown.is_cancelled() {
            drop(_guard);
            let _ = rec.kill().await;
            let _ = rec.wait().await;
            cleanup_if_latest(&state, my_id, owns_phone_sink, prev_sink.as_deref()).await;
            return;
        }
        let mut rt = state.audio_runtime.write().await;
        *rt = AudioRuntimeInfo {
            active: true,
            mode,
            codec: actual_codec,
            prev_sink: prev_sink.clone(),
            sample_rate: actual_sr,
            channels: actual_ch,
            bitrate_kbps: actual_kbps,
        };
    }

    let mode_str = if mode == AudioOutputMode::Phone {
        "phone"
    } else {
        "both"
    };
    let ready_json = serde_json::json!({
        "status": "ready",
        "mode": mode_str,
        "codec": actual_codec_name,
        "sample_rate": actual_sr,
        "channels": actual_ch,
        "frame_ms": FRAME_MS,
        "bitrate_kbps": actual_kbps,
    })
    .to_string();
    if !matches!(
        tokio::time::timeout(Duration::from_secs(2), socket.send(Message::Text(ready_json.into()))).await,
        Ok(Ok(()))
    ) {
        let _ = rec.kill().await;
        let _ = rec.wait().await;
        cleanup_if_latest(&state, my_id, owns_phone_sink, prev_sink.as_deref()).await;
        return;
    }

    info!(
        "audio out streaming started (mode={mode_str}, codec={actual_codec_name}, target={capture_target}, {actual_sr}Hz {actual_ch}ch)"
    );

    let frame_samples = ((actual_sr * FRAME_MS) / 1000) as usize;
    let total_samples = frame_samples * (actual_ch as usize);
    let raw_frame_bytes = total_samples * 4;
    let mut read_buf = vec![0u8; raw_frame_bytes];
    let mut f32_buf = vec![0.0f32; total_samples];
    let mut opus_buf = vec![0u8; 4000];
    let mut pcm_buf = vec![0u8; total_samples * 2];

    let (mut ws_tx, mut ws_rx) = socket.split();
    let shutdown = state.shutdown.clone();
    let mut ping_iv = tokio::time::interval(WS_AUDIO_PING_INTERVAL);
    ping_iv.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    ping_iv.tick().await;
    let mut last_client_rx = tokio::time::Instant::now();
    let mut seq: u32 = 0;

    loop {
        tokio::select! {
            _ = shutdown.cancelled() => break,
            _ = my_cancel.cancelled() => break,
            _ = ping_iv.tick() => {
                if last_client_rx.elapsed() > WS_AUDIO_IDLE_TIMEOUT {
                    warn!("audio out client idle timeout");
                    break;
                }
                if !matches!(
                    tokio::time::timeout(
                        Duration::from_secs(5),
                        ws_tx.send(Message::Ping(Bytes::from_static(b"a"))),
                    ).await,
                    Ok(Ok(()))
                ) {
                    break;
                }
            }
            read_res = stdout.read_exact(&mut read_buf) => {
                match read_res {
                    Ok(_) => {
                        for (i, chunk) in read_buf.chunks_exact(4).enumerate() {
                            let s = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
                            f32_buf[i] = if s.is_finite() { s.clamp(-1.0, 1.0) } else { 0.0 };
                        }
                        let pkt = if let Some(enc) = opus_enc.as_mut() {
                            match enc.encode_float(&f32_buf, frame_samples as c_int, &mut opus_buf) {
                                Ok(n) => encode_packet(PKT_OPUS, seq, &opus_buf[..n]),
                                Err(err) => {
                                    warn!("opus encode error: {err}");
                                    break;
                                }
                            }
                        } else {
                            for (i, &sample) in f32_buf.iter().enumerate() {
                                let bytes = f32_to_i16_le(sample).to_le_bytes();
                                pcm_buf[i * 2] = bytes[0];
                                pcm_buf[i * 2 + 1] = bytes[1];
                            }
                            encode_packet(PKT_PCM_S16, seq, &pcm_buf)
                        };
                        seq = seq.wrapping_add(1);
                        if !matches!(
                            tokio::time::timeout(Duration::from_secs(2), ws_tx.send(Message::Binary(pkt))).await,
                            Ok(Ok(()))
                        ) {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            maybe_msg = ws_rx.next() => {
                match maybe_msg {
                    Some(Ok(Message::Text(txt))) => {
                        last_client_rx = tokio::time::Instant::now();
                        if txt.trim() == "stop" {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) | Some(Ok(Message::Ping(_))) => {
                        last_client_rx = tokio::time::Instant::now();
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }

    let _ = rec.kill().await;
    let _ = rec.wait().await;
    let _ = tokio::time::timeout(Duration::from_millis(200), ws_tx.send(Message::Close(None))).await;

    cleanup_if_latest(&state, my_id, owns_phone_sink, prev_sink.as_deref()).await;

    info!("audio out streaming stopped (mode={mode_str}, frames={seq})");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opus_encoder_compresses_440hz_stereo_frame() {
        let mut enc = OpusEncoder::new(48_000, 2, OPUS_BITRATE_BPS).expect("opus encoder");
        let frame_size = 960;
        let mut pcm = vec![0.0f32; frame_size * 2];
        for i in 0..frame_size {
            let s = (2.0 * std::f32::consts::PI * 440.0 * (i as f32) / 48_000.0).sin() * 0.4;
            pcm[i * 2] = s;
            pcm[i * 2 + 1] = s;
        }
        let mut out = vec![0u8; 4000];
        let n = enc
            .encode_float(&pcm, frame_size as c_int, &mut out)
            .expect("encode opus");
        assert!(n > 10 && n < 600, "unexpected opus packet size: {n}");
    }

    #[test]
    fn opus_encoder_rejects_short_pcm_buffer() {
        let mut enc = OpusEncoder::new(48_000, 2, OPUS_BITRATE_BPS).expect("opus encoder");
        let pcm = vec![0.0f32; 10];
        let mut out = vec![0u8; 4000];
        assert!(enc.encode_float(&pcm, 960, &mut out).is_err());
    }

    #[test]
    fn f32_to_i16_clamps_without_wraparound() {
        assert_eq!(f32_to_i16_le(0.0), 0);
        assert_eq!(f32_to_i16_le(1.8), 32_767);
        assert_eq!(f32_to_i16_le(-2.5), -32_767);
        assert_eq!(f32_to_i16_le(0.5), 16_384);
    }

    #[test]
    fn packet_header_encodes_type_and_seq() {
        let pkt = encode_packet(PKT_OPUS, 0x0403_0201, &[0xaa, 0xbb]);
        assert_eq!(&pkt[..], &[0x01, 0x01, 0x02, 0x03, 0x04, 0xaa, 0xbb]);
    }

    #[test]
    fn pick_restore_sink_prefers_saved_then_bluetooth_over_speaker() {
        let sinks = vec![
            ("10".to_owned(), "alsa_output.pci.Speaker".to_owned()),
            ("20".to_owned(), "bluez_output.24_11.1".to_owned()),
            ("30".to_owned(), PHONE_SINK_NAME.to_owned()),
        ];
        assert_eq!(
            pick_restore_sink(&sinks, Some("bluez_output.24_11.1")),
            Some("bluez_output.24_11.1".to_owned())
        );
        assert_eq!(
            pick_restore_sink(&sinks, Some("alsa_output.pci.Speaker")),
            Some("alsa_output.pci.Speaker".to_owned())
        );
        assert_eq!(
            pick_restore_sink(&sinks, None),
            Some("bluez_output.24_11.1".to_owned())
        );
        assert_eq!(
            pick_restore_sink(&sinks, Some(PHONE_SINK_NAME)),
            Some("bluez_output.24_11.1".to_owned())
        );
    }

    #[test]
    fn build_pw_cat_args_targets_sink_monitor_without_suffix() {
        let args = build_pw_cat_args("kuroko_phone_out.monitor", 48_000, 2);
        assert!(args.iter().any(|a| a == "--target=kuroko_phone_out"));
        let prop_idx = args
            .iter()
            .position(|a| a == "--properties")
            .expect("properties flag");
        assert_eq!(args[prop_idx + 1], "stream.capture.sink=true");
        let fmt_idx = args.iter().position(|a| a == "--format").expect("format flag");
        assert_eq!(args[fmt_idx + 1], "f32");
    }
}
