use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, atomic::AtomicU64},
    time::Duration,
};
use tokio::{
    process::Child,
    sync::{Mutex, RwLock, Semaphore},
};
use tokio_util::sync::CancellationToken;

use crate::{auth::SharedRateLimiter, config::Config};

pub const VIRTUAL_OUTPUT_NAME: &str = "kuroko-phone";
pub const VIRTUAL_OUTPUT_X: u32 = 5000;
const MAX_TERM_SESSIONS: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DisplayMode {
    #[default]
    Mirror,
    Dual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DisplayPreset {
    #[default]
    Hd,
    Laptop,
    Portrait,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StreamQuality {
    Eco,
    #[default]
    Smooth,
    Sharp,
    Compat,
}

impl StreamQuality {
    pub const fn use_gpu(self) -> bool {
        !matches!(self, Self::Compat)
    }

    pub const fn max_fps(self) -> u32 {
        match self {
            Self::Smooth | Self::Sharp => 60,
            Self::Eco | Self::Compat => 30,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AudioOutputMode {
    #[default]
    Laptop,
    Phone,
    Both,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AudioCodecMode {
    #[default]
    Opus,
    Pcm48,
    Pcm24,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct AudioRuntimeInfo {
    pub active: bool,
    pub mode: AudioOutputMode,
    pub codec: AudioCodecMode,
    pub prev_sink: Option<String>,
    pub sample_rate: u32,
    pub channels: u8,
    pub bitrate_kbps: u32,
}

/// Tracks an active Tailscale-bound TCP port forwarder for previewing localhost dev servers.
pub struct PortBridge {
    pub bridge_port: u16,
    pub cancel: CancellationToken,
}

#[derive(Debug, Clone, Default)]
pub struct TelegramConfig {
    pub bot_token: Option<String>,
    pub chat_id: Option<String>,
}

/// Shared application state passed safely across Axum handlers.
pub struct AppState {
    pub config: Config,
    pub config_path: PathBuf,
    pub session_epoch: AtomicU64,
    pub telegram: RwLock<TelegramConfig>,
    pub notify_save_lock: Mutex<()>,
    pub rate_limiter: SharedRateLimiter,
    pub vnc_child: Mutex<Option<Child>>,
    pub vnc_op_lock: Mutex<()>,
    pub vnc_gpu_active: RwLock<bool>,
    pub vnc_target_output: RwLock<Option<String>>,
    pub vnc_bridge_count: AtomicU64,
    pub display_mode: RwLock<DisplayMode>,
    pub display_preset: RwLock<DisplayPreset>,
    pub stream_quality: RwLock<StreamQuality>,
    pub audio_lock: Mutex<()>,
    pub audio_cancel: Mutex<Option<(u64, CancellationToken)>>,
    pub audio_seq_inner: Mutex<u64>,
    pub audio_runtime: RwLock<AudioRuntimeInfo>,
    pub mic_lock: Mutex<()>,
    pub mic_cancel: Mutex<Option<(u64, CancellationToken)>>,
    pub mic_prev_source: Mutex<Option<String>>,
    pub term_sem: Arc<Semaphore>,
    pub remote_cancel: Mutex<Option<(u64, CancellationToken)>>,
    pub port_bridges: Mutex<HashMap<u16, PortBridge>>,
    pub http_client: reqwest::Client,
    pub shutdown: CancellationToken,
}

impl AppState {
    pub fn new(config: Config, config_path: PathBuf) -> Arc<Self> {
        let http_client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        let telegram = TelegramConfig {
            bot_token: config.telegram_bot_token.clone(),
            chat_id: config.telegram_chat_id.clone(),
        };

        Arc::new(Self {
            config,
            config_path,
            session_epoch: AtomicU64::new(1),
            telegram: RwLock::new(telegram),
            notify_save_lock: Mutex::new(()),
            rate_limiter: Mutex::new(Default::default()),
            vnc_child: Mutex::new(None),
            vnc_op_lock: Mutex::new(()),
            vnc_gpu_active: RwLock::new(false),
            vnc_target_output: RwLock::new(None),
            vnc_bridge_count: AtomicU64::new(0),
            display_mode: RwLock::new(DisplayMode::Mirror),
            display_preset: RwLock::new(DisplayPreset::Hd),
            stream_quality: RwLock::new(StreamQuality::Smooth),
            audio_lock: Mutex::new(()),
            audio_cancel: Mutex::new(None),
            audio_seq_inner: Mutex::new(1),
            audio_runtime: RwLock::new(AudioRuntimeInfo::default()),
            mic_lock: Mutex::new(()),
            mic_cancel: Mutex::new(None),
            mic_prev_source: Mutex::new(None),
            term_sem: Arc::new(Semaphore::new(MAX_TERM_SESSIONS)),
            remote_cancel: Mutex::new(None),
            port_bridges: Mutex::new(HashMap::new()),
            http_client,
            shutdown: CancellationToken::new(),
        })
    }

    /// Cleanly terminate child processes, audio/mic streams, virtual outputs, and active TCP bridges on shutdown.
    pub async fn cleanup(&self) {
        self.shutdown.cancel();

        if let Some((_, cancel)) = self.remote_cancel.lock().await.take() {
            cancel.cancel();
        }

        if let Some((_, cancel)) = self.mic_cancel.lock().await.take() {
            cancel.cancel();
        }
        {
            let _m = self.mic_lock.lock().await;
            let prev_src = self.mic_prev_source.lock().await.take();
            crate::routes::mic::cleanup_virtual_mic_pub(prev_src.as_deref()).await;
        }

        if let Some((_, cancel)) = self.audio_cancel.lock().await.take() {
            cancel.cancel();
        }
        {
            let _a = self.audio_lock.lock().await;
            let prev = self.audio_runtime.read().await.prev_sink.clone();
            crate::routes::audio::restore_audio_routing(prev.as_deref()).await;
        }

        let mut bridges = self.port_bridges.lock().await;
        for (_, bridge) in bridges.drain() {
            bridge.cancel.cancel();
        }
        drop(bridges);

        let _op = self.vnc_op_lock.lock().await;

        let mut vnc = self.vnc_child.lock().await;
        if let Some(mut child) = vnc.take() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        *self.vnc_target_output.write().await = None;
        *self.vnc_gpu_active.write().await = false;
        drop(vnc);

        // Always inspect live monitors and rescue workspaces before removing any leftover virtual output
        crate::routes::hypr::rescue_and_remove_virtual_output().await;
    }
}
