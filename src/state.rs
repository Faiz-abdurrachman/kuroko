use serde::{Deserialize, Serialize};
use std::{collections::HashMap, path::PathBuf, sync::Arc};
use tokio::{
    process::{Child, Command},
    sync::{Mutex, RwLock},
};
use tokio_util::sync::CancellationToken;

use crate::{auth::SharedRateLimiter, config::Config, env_detect::detect_wayland_env};

pub const VIRTUAL_OUTPUT_NAME: &str = "kuroko-phone";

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
    pub vnc_gpu_active: RwLock<bool>,
    pub display_mode: RwLock<DisplayMode>,
    pub display_preset: RwLock<DisplayPreset>,
    pub stream_quality: RwLock<StreamQuality>,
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
            vnc_gpu_active: RwLock::new(false),
            display_mode: RwLock::new(DisplayMode::Mirror),
            display_preset: RwLock::new(DisplayPreset::Hd),
            stream_quality: RwLock::new(StreamQuality::Smooth),
            port_bridges: Mutex::new(HashMap::new()),
            http_client,
            shutdown: CancellationToken::new(),
        })
    }

    /// Cleanly terminate child processes, virtual outputs, and active TCP bridges on shutdown.
    pub async fn cleanup(&self) {
        self.shutdown.cancel();

        let mut bridges = self.port_bridges.lock().await;
        for (_, bridge) in bridges.drain() {
            bridge.cancel.cancel();
        }
        drop(bridges);

        let mut vnc = self.vnc_child.lock().await;
        if let Some(mut child) = vnc.take() {
            let _ = child.kill().await;
        }
        drop(vnc);

        // Remove headless virtual monitor if active so no ghost display lingers after shutdown
        if *self.display_mode.read().await == DisplayMode::Dual {
            let wenv = detect_wayland_env();
            let mut cmd = Command::new("hyprctl");
            cmd.args(["output", "remove", VIRTUAL_OUTPUT_NAME])
                .env("XDG_RUNTIME_DIR", &wenv.xdg_runtime_dir);
            if let Some(wd) = &wenv.wayland_display {
                cmd.env("WAYLAND_DISPLAY", wd);
            }
            if let Some(sig) = &wenv.hyprland_signature {
                cmd.env("HYPRLAND_INSTANCE_SIGNATURE", sig);
            }
            let _ = cmd.output().await;
        }
    }
}
