use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, atomic::AtomicU64},
};
use tokio::{
    process::Child,
    sync::{Mutex, RwLock},
};
use tokio_util::sync::CancellationToken;

use crate::{auth::SharedRateLimiter, config::Config};

pub const VIRTUAL_OUTPUT_NAME: &str = "kuroko-phone";
pub const VIRTUAL_OUTPUT_X: u32 = 5000;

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
    pub telegram: RwLock<TelegramConfig>,
    pub rate_limiter: SharedRateLimiter,
    pub vnc_child: Mutex<Option<Child>>,
    pub vnc_op_lock: Mutex<()>,
    pub vnc_gpu_active: RwLock<bool>,
    pub display_mode: RwLock<DisplayMode>,
    pub display_preset: RwLock<DisplayPreset>,
    pub stream_quality: RwLock<StreamQuality>,
    pub audio_lock: Mutex<()>,
    pub audio_seq: AtomicU64,
    pub audio_cancel: Mutex<Option<(u64, CancellationToken)>>,
    pub audio_runtime: RwLock<AudioRuntimeInfo>,
    pub port_bridges: Mutex<HashMap<u16, PortBridge>>,
    pub http_client: reqwest::Client,
    pub shutdown: CancellationToken,
}

impl AppState {
    pub fn new(config: Config, config_path: PathBuf) -> Arc<Self> {
        let http_client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        let telegram = TelegramConfig {
            bot_token: config.telegram_bot_token.clone(),
            chat_id: config.telegram_chat_id.clone(),
        };

        Arc::new(Self {
            config,
            config_path,
            telegram: RwLock::new(telegram),
            rate_limiter: Mutex::new(Default::default()),
            vnc_child: Mutex::new(None),
            vnc_op_lock: Mutex::new(()),
            vnc_gpu_active: RwLock::new(false),
            display_mode: RwLock::new(DisplayMode::Mirror),
            display_preset: RwLock::new(DisplayPreset::Hd),
            stream_quality: RwLock::new(StreamQuality::Smooth),
            audio_lock: Mutex::new(()),
            audio_seq: AtomicU64::new(1),
            audio_cancel: Mutex::new(None),
            audio_runtime: RwLock::new(AudioRuntimeInfo::default()),
            port_bridges: Mutex::new(HashMap::new()),
            http_client,
            shutdown: CancellationToken::new(),
        })
    }

    /// Cleanly terminate child processes, audio streams, virtual outputs, and active TCP bridges on shutdown.
    pub async fn cleanup(&self) {
        self.shutdown.cancel();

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
        }
        drop(vnc);

        // Always inspect live monitors and rescue workspaces before removing any leftover virtual output
        crate::routes::hypr::rescue_and_remove_virtual_output().await;
    }
}
