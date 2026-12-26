use serde::Deserialize;
use std::{fs, path::PathBuf};
use tokio::process::Command;

#[derive(Debug, Clone, Default)]
pub struct WaylandEnv {
    pub xdg_runtime_dir: PathBuf,
    pub wayland_display: Option<String>,
    pub hyprland_signature: Option<String>,
}

/// Dynamically inspect `/run/user/<uid>` so wayvnc and hyprctl work even when
/// kuroko starts via systemd before Hyprland initializes.
pub fn detect_wayland_env() -> WaylandEnv {
    let runtime_dir = std::env::var("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/run/user/1000"));

    let mut env = WaylandEnv {
        xdg_runtime_dir: runtime_dir.clone(),
        wayland_display: std::env::var("WAYLAND_DISPLAY").ok().filter(|s| !s.is_empty()),
        hyprland_signature: std::env::var("HYPRLAND_INSTANCE_SIGNATURE")
            .ok()
            .filter(|s| !s.is_empty()),
    };

    if env.wayland_display.is_none()
        && let Ok(entries) = fs::read_dir(&runtime_dir)
    {
        let mut sockets: Vec<String> = entries
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().to_string();
                if name.starts_with("wayland-") && !name.ends_with(".lock") {
                    Some(name)
                } else {
                    None
                }
            })
            .collect();
        sockets.sort();
        env.wayland_display = sockets.into_iter().next();
    }

    if env.hyprland_signature.is_none() {
        let hypr_dir = runtime_dir.join("hypr");
        if let Ok(entries) = fs::read_dir(&hypr_dir) {
            let mut candidates: Vec<(std::time::SystemTime, String)> = entries
                .flatten()
                .filter_map(|e| {
                    let meta = e.metadata().ok()?;
                    if !meta.is_dir() {
                        return None;
                    }
                    let mtime = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
                    Some((mtime, e.file_name().to_string_lossy().to_string()))
                })
                .collect();
            candidates.sort_by(|a, b| b.0.cmp(&a.0));
            env.hyprland_signature = candidates.into_iter().next().map(|(_, s)| s);
        }
    }

    env
}

#[derive(Debug, Clone, Default)]
pub struct TailscaleInfo {
    pub online: bool,
    pub ip: Option<String>,
    pub dns_name: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TsStatusJson {
    #[serde(rename = "BackendState")]
    backend_state: Option<String>,
    #[serde(rename = "Self")]
    self_node: Option<TsSelfNode>,
}

#[derive(Debug, Deserialize)]
struct TsSelfNode {
    #[serde(rename = "TailscaleIPs")]
    tailscale_ips: Option<Vec<String>>,
    #[serde(rename = "DNSName")]
    dns_name: Option<String>,
}

pub async fn query_tailscale() -> TailscaleInfo {
    let output = Command::new("tailscale")
        .args(["status", "--json"])
        .output()
        .await;

    let Ok(out) = output else {
        return TailscaleInfo::default();
    };
    if !out.status.success() {
        return TailscaleInfo::default();
    }

    let Ok(parsed) = serde_json::from_slice::<TsStatusJson>(&out.stdout) else {
        return TailscaleInfo::default();
    };

    let online = parsed.backend_state.as_deref() == Some("Running");
    let ip = parsed
        .self_node
        .as_ref()
        .and_then(|n| n.tailscale_ips.as_ref())
        .and_then(|ips| ips.iter().find(|ip| ip.contains('.')).cloned());
    let dns_name = parsed
        .self_node
        .and_then(|n| n.dns_name)
        .map(|s| s.trim_end_matches('.').to_owned())
        .filter(|s| !s.is_empty());

    TailscaleInfo {
        online,
        ip,
        dns_name,
    }
}
