use axum::{Json, extract::State};
use serde::{Deserialize, Serialize};
use std::{fs, sync::Arc};
use sysinfo::{Disks, System};
use tokio::{net::TcpStream, process::Command};

use crate::{
    env_detect::{detect_wayland_env, query_tailscale},
    error::AppError,
    state::AppState,
};

#[derive(Debug, Serialize)]
pub struct SystemInfo {
    pub hostname: String,
    pub os: String,
    pub uptime_secs: u64,
    pub cpu_usage: f32,
    pub mem_used_mb: u64,
    pub mem_total_mb: u64,
    pub disk_used_gb: f64,
    pub disk_total_gb: f64,
    pub battery_percent: Option<u8>,
    pub battery_status: Option<String>,
    pub tailscale_ip: Option<String>,
    pub tailscale_dns: Option<String>,
    pub tailscale_online: bool,
    pub vnc_running: bool,
    pub ssh_active: bool,
}

#[derive(Debug, Deserialize)]
pub struct SystemActionPayload {
    pub action: String,
}

fn read_battery() -> (Option<u8>, Option<String>) {
    let base = std::path::Path::new("/sys/class/power_supply");
    let Ok(entries) = fs::read_dir(base) else {
        return (None, None);
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with("BAT") {
            continue;
        }
        let p = entry.path();
        let pct = fs::read_to_string(p.join("capacity"))
            .ok()
            .and_then(|s| s.trim().parse::<u8>().ok());
        let status = fs::read_to_string(p.join("status"))
            .ok()
            .map(|s| s.trim().to_owned());
        return (pct, status);
    }
    (None, None)
}

pub async fn get_system(State(state): State<Arc<AppState>>) -> Result<Json<SystemInfo>, AppError> {
    let vnc_port = state.config.vnc_port;
    let (ts, vnc_running, ssh_out, metrics) = tokio::join!(
        query_tailscale(),
        async move { TcpStream::connect(("127.0.0.1", vnc_port)).await.is_ok() },
        Command::new("systemctl").args(["is-active", "sshd"]).output(),
        tokio::task::spawn_blocking(|| {
            let mut sys = System::new_all();
            sys.refresh_cpu_all();
            std::thread::sleep(std::time::Duration::from_millis(120));
            sys.refresh_cpu_all();
            sys.refresh_memory();

            let cpu_usage = sys.global_cpu_usage();
            let mem_used_mb = sys.used_memory() / (1024 * 1024);
            let mem_total_mb = sys.total_memory() / (1024 * 1024);
            let hostname = System::host_name().unwrap_or_else(|| "arch-laptop".to_owned());
            let os = System::long_os_version().unwrap_or_else(|| "Arch Linux".to_owned());
            let uptime_secs = System::uptime();

            let disks = Disks::new_with_refreshed_list();
            let root_disk = disks
                .iter()
                .find(|d| d.mount_point() == std::path::Path::new("/"))
                .or_else(|| disks.first());

            let (disk_used_gb, disk_total_gb) = match root_disk {
                Some(d) => {
                    let total = d.total_space() as f64 / 1_073_741_824.0;
                    let used = d.total_space().saturating_sub(d.available_space()) as f64
                        / 1_073_741_824.0;
                    (used, total)
                }
                None => (0.0, 0.0),
            };

            let (battery_percent, battery_status) = read_battery();

            (
                hostname,
                os,
                uptime_secs,
                cpu_usage,
                mem_used_mb,
                mem_total_mb,
                disk_used_gb,
                disk_total_gb,
                battery_percent,
                battery_status,
            )
        })
    );

    let (
        hostname,
        os,
        uptime_secs,
        cpu_usage,
        mem_used_mb,
        mem_total_mb,
        disk_used_gb,
        disk_total_gb,
        battery_percent,
        battery_status,
    ) = metrics.map_err(|e| AppError::Internal(e.to_string()))?;

    let ssh_active = ssh_out
        .map(|o| String::from_utf8_lossy(&o.stdout).trim() == "active")
        .unwrap_or(false);

    Ok(Json(SystemInfo {
        hostname,
        os,
        uptime_secs,
        cpu_usage,
        mem_used_mb,
        mem_total_mb,
        disk_used_gb,
        disk_total_gb,
        battery_percent,
        battery_status,
        tailscale_ip: ts.ip,
        tailscale_dns: ts.dns_name,
        tailscale_online: ts.online,
        vnc_running,
        ssh_active,
    }))
}

pub async fn run_action(
    Json(payload): Json<SystemActionPayload>,
) -> Result<Json<serde_json::Value>, AppError> {
    let wenv = detect_wayland_env();

    match payload.action.as_str() {
        "dpms_on" | "dpms_off" => {
            let mode = if payload.action == "dpms_on" { "on" } else { "off" };
            let mut cmd = Command::new("hyprctl");
            cmd.args(["dispatch", "dpms", mode])
                .env("XDG_RUNTIME_DIR", &wenv.xdg_runtime_dir);
            if let Some(wd) = &wenv.wayland_display {
                cmd.env("WAYLAND_DISPLAY", wd);
            }
            if let Some(sig) = &wenv.hyprland_signature {
                cmd.env("HYPRLAND_INSTANCE_SIGNATURE", sig);
            }
            let out = cmd.output().await?;
            if !out.status.success() {
                return Err(AppError::Internal(
                    String::from_utf8_lossy(&out.stderr).trim().to_owned(),
                ));
            }
        }
        "lock" => {
            let status = Command::new("loginctl")
                .arg("lock-session")
                .status()
                .await?;
            if !status.success() {
                return Err(AppError::Internal("loginctl lock-session failed".to_owned()));
            }
        }
        other => {
            return Err(AppError::BadRequest(format!("Unknown action: {other}")));
        }
    }

    Ok(Json(serde_json::json!({ "ok": true })))
}
