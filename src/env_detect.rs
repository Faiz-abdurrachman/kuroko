use serde::Deserialize;
use std::{
    fs,
    os::unix::net::UnixStream,
    path::{Path, PathBuf},
    time::SystemTime,
};
use tokio::process::Command;

#[derive(Debug, Clone, Default)]
pub struct WaylandEnv {
    pub xdg_runtime_dir: PathBuf,
    pub wayland_display: Option<String>,
    pub hyprland_signature: Option<String>,
}

fn is_live_unix_socket(path: &Path) -> bool {
    UnixStream::connect(path).is_ok()
}

fn resolve_live_wayland_socket(runtime_dir: &Path, env_val: Option<&str>) -> Option<String> {
    if let Some(wd) = env_val.filter(|s| !s.is_empty())
        && is_live_unix_socket(&runtime_dir.join(wd))
    {
        return Some(wd.to_owned());
    }

    let entries = fs::read_dir(runtime_dir).ok()?;
    let mut sockets: Vec<(SystemTime, String)> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            if !name.starts_with("wayland-") || name.ends_with(".lock") {
                return None;
            }
            let path = e.path();
            if !is_live_unix_socket(&path) {
                return None;
            }
            let mtime = e
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .unwrap_or(SystemTime::UNIX_EPOCH);
            Some((mtime, name))
        })
        .collect();
    sockets.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    sockets.into_iter().next().map(|(_, s)| s)
}

fn resolve_live_hyprland_sig(runtime_dir: &Path, env_val: Option<&str>) -> Option<String> {
    let hypr_dir = runtime_dir.join("hypr");
    if let Some(sig) = env_val.filter(|s| !s.is_empty())
        && is_live_unix_socket(&hypr_dir.join(sig).join(".socket.sock"))
    {
        return Some(sig.to_owned());
    }

    let entries = fs::read_dir(&hypr_dir).ok()?;
    let mut candidates: Vec<(SystemTime, String)> = entries
        .flatten()
        .filter_map(|e| {
            let meta = e.metadata().ok()?;
            if !meta.is_dir() {
                return None;
            }
            let sock = e.path().join(".socket.sock");
            if !is_live_unix_socket(&sock) {
                return None;
            }
            let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            Some((mtime, e.file_name().to_string_lossy().to_string()))
        })
        .collect();
    candidates.sort_by(|a, b| b.0.cmp(&a.0));
    candidates.into_iter().next().map(|(_, s)| s)
}

/// Dynamically inspect `/run/user/<uid>` and verify socket liveness so wayvnc and
/// hyprctl automatically recover whenever Hyprland restarts or changes instance signature.
pub fn detect_wayland_env() -> WaylandEnv {
    let runtime_dir = std::env::var("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/run/user/1000"));

    let env_wd = std::env::var("WAYLAND_DISPLAY").ok();
    let env_sig = std::env::var("HYPRLAND_INSTANCE_SIGNATURE").ok();

    WaylandEnv {
        wayland_display: resolve_live_wayland_socket(&runtime_dir, env_wd.as_deref()),
        hyprland_signature: resolve_live_hyprland_sig(&runtime_dir, env_sig.as_deref()),
        xdg_runtime_dir: runtime_dir,
    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixListener;

    #[test]
    fn resolves_live_hyprland_and_wayland_sockets_ignoring_stale_env() {
        let base = std::env::temp_dir().join(format!("kuroko-env-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let dead_sig = "dead_sig_1";
        let live_sig = "live_sig_2";
        fs::create_dir_all(base.join("hypr").join(dead_sig)).unwrap();
        fs::create_dir_all(base.join("hypr").join(live_sig)).unwrap();

        // Create and immediately drop a listener so the dead socket file lingers without a server
        let dead_sock_path = base.join("hypr").join(dead_sig).join(".socket.sock");
        {
            let _dead = UnixListener::bind(&dead_sock_path).unwrap();
        }
        let dead_wl = base.join("wayland-0");
        {
            let _dead = UnixListener::bind(&dead_wl).unwrap();
        }

        // Keep live listeners bound while resolving
        let _live_hypr =
            UnixListener::bind(base.join("hypr").join(live_sig).join(".socket.sock")).unwrap();
        let _live_wl = UnixListener::bind(base.join("wayland-1")).unwrap();

        assert_eq!(
            resolve_live_hyprland_sig(&base, Some(dead_sig)).as_deref(),
            Some(live_sig)
        );
        assert_eq!(
            resolve_live_wayland_socket(&base, Some("wayland-0")).as_deref(),
            Some("wayland-1")
        );

        let _ = fs::remove_dir_all(&base);
    }
}

