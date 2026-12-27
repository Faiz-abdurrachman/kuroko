use axum::{Json, extract::State};
use serde::{Deserialize, Serialize};
use std::{path::PathBuf, sync::Arc};
use tokio::process::Command;

use crate::{
    config::home_dir,
    env_detect::detect_wayland_env,
    error::AppError,
    state::{AppState, VIRTUAL_OUTPUT_NAME},
};

#[derive(Debug, Deserialize)]
struct HyprWorkspaceRaw {
    id: i32,
    name: String,
    windows: u32,
    #[serde(default)]
    lastwindowtitle: String,
}

#[derive(Debug, Default, Deserialize)]
struct HyprActiveWindowRaw {
    #[serde(default)]
    title: String,
    #[serde(default)]
    class: String,
    #[serde(default)]
    address: String,
    #[serde(default)]
    fullscreen: i32,
    #[serde(default, rename = "fullscreenClient")]
    fullscreen_client: i32,
}

#[derive(Debug, Deserialize)]
struct HyprBindRaw {
    #[serde(default)]
    description: String,
    #[serde(default)]
    dispatcher: String,
    #[serde(default)]
    arg: String,
}

#[derive(Debug, Deserialize)]
struct HyprMonitorWorkspaceRef {
    id: i32,
}

#[derive(Debug, Deserialize)]
struct HyprMonitorRaw {
    name: String,
    width: u32,
    height: u32,
    #[serde(rename = "activeWorkspace")]
    active_workspace: HyprMonitorWorkspaceRef,
}

#[derive(Debug, Clone)]
pub struct MonitorInfo {
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub active_ws: i32,
}

#[derive(Debug, Serialize)]
pub struct WorkspaceItem {
    pub id: i32,
    pub name: String,
    pub windows: u32,
    pub last_title: String,
}

#[derive(Debug, Serialize)]
pub struct HyprStateResponse {
    pub active_id: i32,
    pub laptop_ws_id: Option<i32>,
    pub dual_active: bool,
    pub active_title: String,
    pub workspaces: Vec<WorkspaceItem>,
}

#[derive(Debug, Deserialize)]
pub struct HyprActionPayload {
    pub action: String,
    pub arg: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct HyprActionResponse {
    pub ok: bool,
    pub label: String,
    pub active_id: i32,
    pub laptop_ws_id: Option<i32>,
    pub dual_active: bool,
    pub workspaces: Vec<WorkspaceItem>,
}

pub async fn run_hyprctl(args: &[&str]) -> Result<String, AppError> {
    let wenv = detect_wayland_env();
    let mut cmd = Command::new("hyprctl");
    cmd.args(args)
        .env("XDG_RUNTIME_DIR", &wenv.xdg_runtime_dir);
    if let Some(wd) = &wenv.wayland_display {
        cmd.env("WAYLAND_DISPLAY", wd);
    }
    if let Some(sig) = &wenv.hyprland_signature {
        cmd.env("HYPRLAND_INSTANCE_SIGNATURE", sig);
    }

    let out = cmd.output().await?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        let msg = if !stderr.is_empty() { stderr } else { stdout };
        return Err(AppError::Internal(format!("hyprctl error: {msg}")));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

pub async fn read_monitors() -> Vec<MonitorInfo> {
    let Ok(raw) = run_hyprctl(&["monitors", "-j"]).await else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<HyprMonitorRaw>>(&raw)
        .unwrap_or_default()
        .into_iter()
        .map(|m| MonitorInfo {
            name: m.name,
            width: m.width,
            height: m.height,
            active_ws: m.active_workspace.id,
        })
        .collect()
}

pub fn pick_primary_monitor(monitors: &[MonitorInfo]) -> Option<&MonitorInfo> {
    let is_virtual = |name: &str| name == VIRTUAL_OUTPUT_NAME || name.starts_with("HEADLESS-");
    monitors
        .iter()
        .find(|m| {
            m.name.starts_with("eDP-")
                || m.name.starts_with("LVDS-")
                || m.name.starts_with("DSI-")
        })
        .or_else(|| monitors.iter().find(|m| !is_virtual(&m.name)))
        .or_else(|| monitors.first())
}

pub fn find_virtual_monitor(monitors: &[MonitorInfo]) -> Option<&MonitorInfo> {
    monitors.iter().find(|m| m.name == VIRTUAL_OUTPUT_NAME)
}

/// Move workspace `target_ws` onto `kuroko-phone` and activate it without disturbing the laptop monitor.
pub async fn switch_phone_workspace(target_ws: i32) -> Result<(), AppError> {
    let ws_str = target_ws.to_string();
    let move_arg = format!("{ws_str} {VIRTUAL_OUTPUT_NAME}");
    let _ = run_hyprctl(&["dispatch", "moveworkspacetomonitor", &move_arg]).await;
    run_hyprctl(&["dispatch", "focusmonitor", VIRTUAL_OUTPUT_NAME]).await?;
    run_hyprctl(&["dispatch", "workspace", &ws_str]).await?;
    Ok(())
}

/// Pick the best workspace ID (1..=10) for the virtual phone display that isn't active on the laptop.
pub async fn pick_initial_phone_workspace(laptop_ws: i32) -> i32 {
    let existing: Vec<i32> = run_hyprctl(&["workspaces", "-j"])
        .await
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<HyprWorkspaceRaw>>(&s).ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|w| w.id > 0 && w.id <= 10 && w.id != laptop_ws)
        .map(|w| w.id)
        .collect();

    if let Some(&first_existing) = existing.iter().min() {
        return first_existing;
    }

    (1..=10).find(|&n| n != laptop_ws).unwrap_or(2)
}

/// Trigger voice dictation in the focused CLI agent (F5) via configured hook or universal Hyprland sendshortcut.
pub async fn trigger_voice_hotkey(custom_cmd: Option<&str>) {
    let wenv = detect_wayland_env();

    let hook_path: Option<PathBuf> = custom_cmd
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            home_dir()
                .ok()
                .map(|h| h.join(".local/bin/hypr-agy-voice.sh"))
                .filter(|p| p.exists())
        });

    if let Some(script) = hook_path {
        let mut cmd = Command::new(&script);
        cmd.env("XDG_RUNTIME_DIR", &wenv.xdg_runtime_dir);
        if let Some(wd) = &wenv.wayland_display {
            cmd.env("WAYLAND_DISPLAY", wd);
        }
        if let Some(sig) = &wenv.hyprland_signature {
            cmd.env("HYPRLAND_INSTANCE_SIGNATURE", sig);
        }
        let _ = cmd.status().await;
        return;
    }

    // Universal fallback for any Hyprland setup: send F5 directly to the active window
    if let Ok(raw) = run_hyprctl(&["activewindow", "-j"]).await
        && let Ok(win) = serde_json::from_str::<HyprActiveWindowRaw>(&raw)
        && !win.address.is_empty()
    {
        let chord = format!(", F5, address:{}", win.address);
        let _ = run_hyprctl(&["dispatch", "sendshortcut", &chord]).await;
    }
}

pub async fn read_basic_hypr_summary() -> (i32, String) {
    let (active_raw, win_raw) = tokio::join!(
        run_hyprctl(&["activeworkspace", "-j"]),
        run_hyprctl(&["activewindow", "-j"]),
    );
    let active_ws = active_raw
        .ok()
        .and_then(|s| serde_json::from_str::<HyprWorkspaceRaw>(&s).ok())
        .map(|w| w.id)
        .unwrap_or(1);
    let active_title = win_raw
        .ok()
        .and_then(|s| serde_json::from_str::<HyprActiveWindowRaw>(&s).ok())
        .map(|w| w.title)
        .unwrap_or_default();
    (active_ws, active_title)
}

async fn read_state() -> Result<HyprStateResponse, AppError> {
    let (active_raw, list_raw, win_raw, monitors) = tokio::join!(
        run_hyprctl(&["activeworkspace", "-j"]),
        run_hyprctl(&["workspaces", "-j"]),
        run_hyprctl(&["activewindow", "-j"]),
        read_monitors()
    );

    let active_ws: HyprWorkspaceRaw =
        serde_json::from_str(&active_raw?).unwrap_or(HyprWorkspaceRaw {
            id: 1,
            name: "1".to_owned(),
            windows: 0,
            lastwindowtitle: String::new(),
        });

    let mut workspaces: Vec<WorkspaceItem> = list_raw
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<HyprWorkspaceRaw>>(&s).ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|w| w.id > 0)
        .map(|w| WorkspaceItem {
            id: w.id,
            name: w.name,
            windows: w.windows,
            last_title: w.lastwindowtitle,
        })
        .collect();

    workspaces.sort_by_key(|w| w.id);

    let active_title = win_raw
        .ok()
        .and_then(|s| serde_json::from_str::<HyprActiveWindowRaw>(&s).ok())
        .map(|w| w.title)
        .unwrap_or_default();

    let vmon = find_virtual_monitor(&monitors);
    let pmon = pick_primary_monitor(&monitors);
    let dual_active = vmon.is_some();

    let active_id = if let Some(vm) = vmon {
        if vm.active_ws > 0 {
            vm.active_ws
        } else {
            active_ws.id.max(1)
        }
    } else {
        active_ws.id
    };

    let laptop_ws_id = if dual_active {
        pmon.map(|m| m.active_ws).filter(|&id| id > 0)
    } else {
        None
    };

    Ok(HyprStateResponse {
        active_id,
        laptop_ws_id,
        dual_active,
        active_title,
        workspaces,
    })
}

async fn read_live_binds() -> Vec<HyprBindRaw> {
    let Ok(raw) = run_hyprctl(&["binds", "-j"]).await else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<HyprBindRaw>>(&raw).unwrap_or_default()
}

fn find_bind_by_desc<'a>(binds: &'a [HyprBindRaw], needle: &str) -> Option<&'a HyprBindRaw> {
    let needle_low = needle.to_lowercase();
    binds
        .iter()
        .find(|b| b.description.to_lowercase().contains(&needle_low))
}

async fn dispatch_bind_or_fallback(
    binds: &[HyprBindRaw],
    desc_needle: &str,
    fallback_dispatcher: &str,
    fallback_arg: &str,
) -> Result<(), AppError> {
    if let Some(b) = find_bind_by_desc(binds, desc_needle)
        && !b.dispatcher.is_empty()
    {
        if b.arg.is_empty() {
            run_hyprctl(&["dispatch", &b.dispatcher]).await?;
        } else {
            run_hyprctl(&["dispatch", &b.dispatcher, &b.arg]).await?;
        }
        return Ok(());
    }

    if fallback_arg.is_empty() {
        run_hyprctl(&["dispatch", fallback_dispatcher]).await?;
    } else {
        run_hyprctl(&["dispatch", fallback_dispatcher, fallback_arg]).await?;
    }
    Ok(())
}

fn is_dangerous_bind(b: &HyprBindRaw) -> bool {
    let desc = b.description.to_lowercase();
    let arg = b.arg.to_lowercase();
    desc.contains("kill hyprland")
        || desc.contains("logout")
        || arg.contains("logout")
        || arg.contains("poweroff")
        || arg.contains("reboot")
}

fn is_terminal_class(class: &str) -> bool {
    matches!(
        class.to_lowercase().as_str(),
        "kitty"
            | "alacritty"
            | "foot"
            | "ghostty"
            | "org.wezfurlong.wezterm"
            | "com.mitchellh.ghostty"
    )
}

pub async fn get_state() -> Result<Json<HyprStateResponse>, AppError> {
    Ok(Json(read_state().await?))
}

async fn find_adjacent_phone_ws(cur: i32, laptop_ws: i32, step: i32) -> i32 {
    let mut cand = cur;
    for _ in 0..10 {
        cand += step;
        if cand < 1 {
            cand = 10;
        } else if cand > 10 {
            cand = 1;
        }
        if cand != laptop_ws {
            return cand;
        }
    }
    cur
}

async fn find_empty_phone_ws(laptop_ws: i32) -> i32 {
    let occupied: std::collections::HashSet<i32> = run_hyprctl(&["workspaces", "-j"])
        .await
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<HyprWorkspaceRaw>>(&s).ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|w| w.id > 0)
        .map(|w| w.id)
        .collect();

    (1..=10)
        .find(|n| *n != laptop_ws && !occupied.contains(n))
        .unwrap_or_else(|| (1..=10).find(|n| *n != laptop_ws).unwrap_or(2))
}

pub async fn run_action(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<HyprActionPayload>,
) -> Result<Json<HyprActionResponse>, AppError> {
    let monitors = read_monitors().await;
    let vmon = find_virtual_monitor(&monitors).cloned();
    let pmon = pick_primary_monitor(&monitors).cloned();
    let dual = vmon.is_some();

    // In Dual mode, actions from Kuroko target the phone's virtual display so the laptop stays untouched
    if dual
        && !matches!(
            payload.action.as_str(),
            "swap_screens"
                | "pull_from_laptop"
                | "vol_up"
                | "vol_down"
                | "vol_mute"
                | "bright_up"
                | "bright_down"
                | "media_play_pause"
                | "media_prev"
                | "media_next"
                | "media_seek_back"
                | "media_seek_fwd"
                | "dpms_toggle"
                | "lock"
        )
    {
        let _ = run_hyprctl(&["dispatch", "focusmonitor", VIRTUAL_OUTPUT_NAME]).await;
    }

    let label = match payload.action.as_str() {
        "ws_next" => {
            if let Some(vm) = &vmon {
                let laptop_ws = pmon.as_ref().map(|m| m.active_ws).unwrap_or(-1);
                let target = find_adjacent_phone_ws(vm.active_ws.max(1), laptop_ws, 1).await;
                switch_phone_workspace(target).await?;
                format!("HP → Layar {target}")
            } else {
                run_hyprctl(&["dispatch", "workspace", "r+1"]).await?;
                "Layar kanan".to_owned()
            }
        }
        "ws_prev" => {
            if let Some(vm) = &vmon {
                let laptop_ws = pmon.as_ref().map(|m| m.active_ws).unwrap_or(-1);
                let target = find_adjacent_phone_ws(vm.active_ws.max(1), laptop_ws, -1).await;
                switch_phone_workspace(target).await?;
                format!("HP → Layar {target}")
            } else {
                run_hyprctl(&["dispatch", "workspace", "r-1"]).await?;
                "Layar kiri".to_owned()
            }
        }
        "ws_empty" => {
            if vmon.is_some() {
                let laptop_ws = pmon.as_ref().map(|m| m.active_ws).unwrap_or(-1);
                let target = find_empty_phone_ws(laptop_ws).await;
                switch_phone_workspace(target).await?;
                format!("HP → Layar {target}")
            } else {
                run_hyprctl(&["dispatch", "workspace", "empty"]).await?;
                "Layar baru".to_owned()
            }
        }
        "ws_goto" => {
            let num: i32 = payload
                .arg
                .as_deref()
                .and_then(|s| s.trim().parse::<i32>().ok())
                .filter(|&n| (1..=10).contains(&n))
                .ok_or_else(|| AppError::BadRequest("Workspace must be 1..10".to_owned()))?;
            if vmon.is_some() {
                let laptop_ws = pmon.as_ref().map(|m| m.active_ws).unwrap_or(-1);
                if num == laptop_ws {
                    format!("WS {num} aktif di Laptop — pakai ⇄ untuk tukar")
                } else {
                    switch_phone_workspace(num).await?;
                    format!("HP → Layar {num}")
                }
            } else {
                let arg = num.to_string();
                run_hyprctl(&["dispatch", "workspace", &arg]).await?;
                format!("Layar {num}")
            }
        }
        "swap_screens" => {
            if let Some(pm) = &pmon
                && vmon.is_some()
            {
                let pair = format!("{} {}", pm.name, VIRTUAL_OUTPUT_NAME);
                run_hyprctl(&["dispatch", "swapactiveworkspaces", &pair]).await?;
                "Layar Laptop ↔ HP ditukar".to_owned()
            } else {
                "Aktifkan mode Dual dulu".to_owned()
            }
        }
        "push_to_laptop" => {
            if let Some(pm) = &pmon
                && vmon.is_some()
                && pm.active_ws > 0
            {
                let target = pm.active_ws.to_string();
                run_hyprctl(&["dispatch", "focusmonitor", VIRTUAL_OUTPUT_NAME]).await?;
                run_hyprctl(&["dispatch", "movetoworkspacesilent", &target]).await?;
                format!("Window dikirim ke Laptop (WS {})", pm.active_ws)
            } else {
                "Aktifkan mode Dual dulu".to_owned()
            }
        }
        "pull_from_laptop" => {
            if let (Some(pm), Some(vm)) = (&pmon, &vmon)
                && vm.active_ws > 0
            {
                let target = vm.active_ws.to_string();
                run_hyprctl(&["dispatch", "focusmonitor", &pm.name]).await?;
                run_hyprctl(&["dispatch", "movetoworkspacesilent", &target]).await?;
                let _ = run_hyprctl(&["dispatch", "focusmonitor", VIRTUAL_OUTPUT_NAME]).await;
                format!("Window ditarik ke HP (WS {})", vm.active_ws)
            } else {
                "Aktifkan mode Dual dulu".to_owned()
            }
        }
        "move_ws_next" => {
            if let Some(vm) = &vmon {
                let laptop_ws = pmon.as_ref().map(|m| m.active_ws).unwrap_or(-1);
                let target = find_adjacent_phone_ws(vm.active_ws.max(1), laptop_ws, 1).await;
                let ws_str = target.to_string();
                run_hyprctl(&["dispatch", "movetoworkspacesilent", &ws_str]).await?;
                switch_phone_workspace(target).await?;
                format!("Pindah jendela → {target}")
            } else {
                run_hyprctl(&["dispatch", "movetoworkspace", "r+1"]).await?;
                "Pindah jendela → kanan".to_owned()
            }
        }
        "move_ws_prev" => {
            if let Some(vm) = &vmon {
                let laptop_ws = pmon.as_ref().map(|m| m.active_ws).unwrap_or(-1);
                let target = find_adjacent_phone_ws(vm.active_ws.max(1), laptop_ws, -1).await;
                let ws_str = target.to_string();
                run_hyprctl(&["dispatch", "movetoworkspacesilent", &ws_str]).await?;
                switch_phone_workspace(target).await?;
                format!("Pindah jendela → {target}")
            } else {
                run_hyprctl(&["dispatch", "movetoworkspace", "r-1"]).await?;
                "Pindah jendela → kiri".to_owned()
            }
        }
        "move_ws_goto" => {
            let num: i32 = payload
                .arg
                .as_deref()
                .and_then(|s| s.trim().parse::<i32>().ok())
                .filter(|&n| (1..=10).contains(&n))
                .ok_or_else(|| AppError::BadRequest("Workspace must be 1..10".to_owned()))?;
            let arg = num.to_string();
            if vmon.is_some() {
                let laptop_ws = pmon.as_ref().map(|m| m.active_ws).unwrap_or(-1);
                if num == laptop_ws {
                    run_hyprctl(&["dispatch", "movetoworkspacesilent", &arg]).await?;
                    format!("Window dikirim ke Laptop (WS {num})")
                } else {
                    run_hyprctl(&["dispatch", "movetoworkspacesilent", &arg]).await?;
                    switch_phone_workspace(num).await?;
                    format!("Pindah jendela → {num}")
                }
            } else {
                run_hyprctl(&["dispatch", "movetoworkspace", &arg]).await?;
                format!("Pindah jendela → {num}")
            }
        }
        "move_ws_empty" => {
            if vmon.is_some() {
                let laptop_ws = pmon.as_ref().map(|m| m.active_ws).unwrap_or(-1);
                let target = find_empty_phone_ws(laptop_ws).await;
                let arg = target.to_string();
                run_hyprctl(&["dispatch", "movetoworkspacesilent", &arg]).await?;
                switch_phone_workspace(target).await?;
                format!("Pindah jendela → {target}")
            } else {
                run_hyprctl(&["dispatch", "movetoworkspace", "empty"]).await?;
                "Pindah jendela → baru".to_owned()
            }
        }
        "focus_left" => {
            run_hyprctl(&["dispatch", "movefocus", "l"]).await?;
            "Fokus kiri".to_owned()
        }
        "focus_right" => {
            run_hyprctl(&["dispatch", "movefocus", "r"]).await?;
            "Fokus kanan".to_owned()
        }
        "focus_up" => {
            run_hyprctl(&["dispatch", "movefocus", "u"]).await?;
            "Fokus atas".to_owned()
        }
        "focus_down" => {
            run_hyprctl(&["dispatch", "movefocus", "d"]).await?;
            "Fokus bawah".to_owned()
        }
        "cycle_window" => {
            run_hyprctl(&["dispatch", "cyclenext"]).await?;
            "Ganti jendela".to_owned()
        }
        "fullscreen" => {
            run_hyprctl(&["dispatch", "fullscreen", "0"]).await?;
            "Fullscreen".to_owned()
        }
        "fake_fullscreen" => {
            let win_raw = run_hyprctl(&["activewindow", "-j"]).await.unwrap_or_default();
            let win: HyprActiveWindowRaw = serde_json::from_str(&win_raw).unwrap_or_default();
            let target = if win.fullscreen == 0 && win.fullscreen_client == 2 {
                "0 0"
            } else {
                "0 2"
            };
            run_hyprctl(&["dispatch", "fullscreenstate", target]).await?;
            "Fullscreen dalam window".to_owned()
        }
        "dpms_toggle" => {
            run_hyprctl(&["dispatch", "dpms", "toggle"]).await?;
            "Toggle layar laptop".to_owned()
        }
        "toggle_floating" => {
            run_hyprctl(&["dispatch", "togglefloating"]).await?;
            "Toggle floating".to_owned()
        }
        "scratchpad" => {
            run_hyprctl(&["dispatch", "togglespecialworkspace"]).await?;
            "Scratchpad".to_owned()
        }
        "close_window" => {
            let binds = read_live_binds().await;
            dispatch_bind_or_fallback(&binds, "close focused window", "killactive", "").await?;
            "Tutup jendela".to_owned()
        }
        "open_terminal" => {
            let binds = read_live_binds().await;
            dispatch_bind_or_fallback(&binds, "terminal emulator", "exec", "kitty").await?;
            "Buka terminal".to_owned()
        }
        "open_browser" => {
            let binds = read_live_binds().await;
            dispatch_bind_or_fallback(&binds, "web browser", "exec", "chromium").await?;
            "Buka browser".to_owned()
        }
        "open_editor" => {
            let binds = read_live_binds().await;
            dispatch_bind_or_fallback(&binds, "text editor", "exec", "code").await?;
            "Buka editor".to_owned()
        }
        "open_files" => {
            let binds = read_live_binds().await;
            dispatch_bind_or_fallback(&binds, "file explorer", "exec", "dolphin").await?;
            "Buka file manager".to_owned()
        }
        "app_launcher" => {
            let binds = read_live_binds().await;
            dispatch_bind_or_fallback(&binds, "application finder", "exec", "rofi -show drun")
                .await?;
            "App launcher".to_owned()
        }
        "vol_up" => {
            let binds = read_live_binds().await;
            dispatch_bind_or_fallback(&binds, "increase volume", "exec", "wpctl set-volume -l 1.2 @DEFAULT_AUDIO_SINK@ 5%+")
                .await?;
            "Volume +".to_owned()
        }
        "vol_down" => {
            let binds = read_live_binds().await;
            dispatch_bind_or_fallback(&binds, "decrease volume", "exec", "wpctl set-volume @DEFAULT_AUDIO_SINK@ 5%-")
                .await?;
            "Volume -".to_owned()
        }
        "vol_mute" => {
            let binds = read_live_binds().await;
            dispatch_bind_or_fallback(&binds, "toggle mute output", "exec", "wpctl set-mute @DEFAULT_AUDIO_SINK@ toggle")
                .await?;
            "Mute".to_owned()
        }
        "bright_up" => {
            let binds = read_live_binds().await;
            dispatch_bind_or_fallback(&binds, "increase brightness", "exec", "brightnessctl set +5%")
                .await?;
            "Kecerahan +".to_owned()
        }
        "bright_down" => {
            let binds = read_live_binds().await;
            dispatch_bind_or_fallback(&binds, "decrease brightness", "exec", "brightnessctl set 5%-")
                .await?;
            "Kecerahan -".to_owned()
        }
        "media_play_pause" => {
            let _ = Command::new("playerctl").arg("play-pause").status().await;
            "Play / Pause".to_owned()
        }
        "media_next" => {
            let _ = Command::new("playerctl").arg("next").status().await;
            "Media berikutnya".to_owned()
        }
        "media_prev" => {
            let _ = Command::new("playerctl").arg("previous").status().await;
            "Media sebelumnya".to_owned()
        }
        "media_seek_back" => {
            let _ = Command::new("playerctl").args(["position", "10-"]).status().await;
            "Mundur 10 detik".to_owned()
        }
        "media_seek_fwd" => {
            let _ = Command::new("playerctl").args(["position", "10+"]).status().await;
            "Maju 10 detik".to_owned()
        }
        "agy_voice" => {
            trigger_voice_hotkey(state.config.voice_trigger_cmd.as_deref()).await;
            "Voice (F5)".to_owned()
        }
        "show_tmux" => {
            let raw = payload.arg.as_deref().unwrap_or("vibe");
            let session = crate::routes::terminal::validate_session_name(raw)?;
            let exec_cmd = format!(
                "kitty --title 'agy ({session})' -e tmux new-session -A -s {session}"
            );
            run_hyprctl(&["dispatch", "exec", &exec_cmd]).await?;
            format!("Terminal '{session}' dibuka di layar")
        }
        "type_text" => {
            let text = payload
                .arg
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| AppError::BadRequest("Text is empty".to_owned()))?;

            let wenv = detect_wayland_env();
            let mut copy_cmd = Command::new("wl-copy");
            copy_cmd
                .env("XDG_RUNTIME_DIR", &wenv.xdg_runtime_dir)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            if let Some(wd) = &wenv.wayland_display {
                copy_cmd.env("WAYLAND_DISPLAY", wd);
            }
            let mut child = copy_cmd.spawn()?;
            if let Some(mut stdin) = child.stdin.take() {
                use tokio::io::AsyncWriteExt;
                let _ = stdin.write_all(text.as_bytes()).await;
            }
            let _ = child.wait().await;

            let win_raw = run_hyprctl(&["activewindow", "-j"]).await.unwrap_or_default();
            let win: HyprActiveWindowRaw = serde_json::from_str(&win_raw).unwrap_or_default();

            let paste_chord = if is_terminal_class(&win.class) {
                format!("CTRL SHIFT, V, address:{}", win.address)
            } else {
                format!("CTRL, V, address:{}", win.address)
            };

            tokio::time::sleep(std::time::Duration::from_millis(60)).await;
            if !win.address.is_empty() {
                let _ = run_hyprctl(&["dispatch", "sendshortcut", &paste_chord]).await;
            }
            "Terkirim ke layar".to_owned()
        }
        "send_key" => {
            let key = payload.arg.as_deref().unwrap_or("Return");
            let win_raw = run_hyprctl(&["activewindow", "-j"]).await.unwrap_or_default();
            let win: HyprActiveWindowRaw = serde_json::from_str(&win_raw).unwrap_or_default();

            if key == "clear_prompt" {
                if !win.address.is_empty() {
                    if is_terminal_class(&win.class) {
                        let _ = run_hyprctl(&[
                            "dispatch",
                            "sendshortcut",
                            &format!("CTRL, E, address:{}", win.address),
                        ])
                        .await;
                        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                        let _ = run_hyprctl(&[
                            "dispatch",
                            "sendshortcut",
                            &format!("CTRL, U, address:{}", win.address),
                        ])
                        .await;
                    } else {
                        let _ = run_hyprctl(&[
                            "dispatch",
                            "sendshortcut",
                            &format!("CTRL, A, address:{}", win.address),
                        ])
                        .await;
                        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                        let _ = run_hyprctl(&[
                            "dispatch",
                            "sendshortcut",
                            &format!(", BackSpace, address:{}", win.address),
                        ])
                        .await;
                    }
                }
                "Hapus prompt".to_owned()
            } else {
                let is_term = is_terminal_class(&win.class);
                let chord = match key {
                    "Return" | "Enter" => ", Return",
                    "Escape" => ", Escape",
                    "BackSpace" => ", BackSpace",
                    "Tab" => ", Tab",
                    "Up" => ", Up",
                    "Down" => ", Down",
                    "Left" => ", Left",
                    "Right" => ", Right",
                    "Prior" | "PageUp" => ", Prior",
                    "Next" | "PageDown" => ", Next",
                    "ctrl_c" => "CTRL, C",
                    "ctrl_z" => "CTRL, Z",
                    "ctrl_shift_z" => "CTRL SHIFT, Z",
                    "ctrl_t" => {
                        if is_term {
                            "CTRL SHIFT, T"
                        } else {
                            "CTRL, T"
                        }
                    }
                    "ctrl_w" => {
                        if is_term {
                            "CTRL SHIFT, W"
                        } else {
                            "CTRL, W"
                        }
                    }
                    "alt_backspace" => "ALT, BackSpace",
                    other => {
                        return Err(AppError::BadRequest(format!("Unsupported key: {other}")));
                    }
                };
                if !win.address.is_empty() {
                    let full = format!("{chord}, address:{}", win.address);
                    let _ = run_hyprctl(&["dispatch", "sendshortcut", &full]).await;
                }
                key.to_owned()
            }
        }
        "lock" => {
            let status = Command::new("loginctl")
                .arg("lock-session")
                .status()
                .await?;
            if !status.success() {
                return Err(AppError::Internal("lock-session failed".to_owned()));
            }
            "Lock screen".to_owned()
        }
        "match_bind" => {
            let query = payload
                .arg
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| AppError::BadRequest("Empty query".to_owned()))?
                .to_lowercase();
            let binds = read_live_binds().await;
            let words: Vec<&str> = query.split_whitespace().filter(|w| w.len() >= 3).collect();
            let matched = binds.iter().find(|b| {
                !is_dangerous_bind(b)
                    && !b.dispatcher.is_empty()
                    && !words.is_empty()
                    && words
                        .iter()
                        .all(|w| b.description.to_lowercase().contains(w))
            });
            let Some(bind) = matched else {
                return Err(AppError::NotFound(format!("No shortcut matched: {query}")));
            };
            if bind.arg.is_empty() {
                run_hyprctl(&["dispatch", &bind.dispatcher]).await?;
            } else {
                run_hyprctl(&["dispatch", &bind.dispatcher, &bind.arg]).await?;
            }
            bind.description
                .split(']')
                .next_back()
                .unwrap_or(&bind.description)
                .trim()
                .to_owned()
        }
        other => {
            return Err(AppError::BadRequest(format!("Unknown action: {other}")));
        }
    };

    let hypr_state = read_state().await.unwrap_or(HyprStateResponse {
        active_id: 1,
        laptop_ws_id: None,
        dual_active: false,
        active_title: String::new(),
        workspaces: Vec::new(),
    });

    Ok(Json(HyprActionResponse {
        ok: true,
        label,
        active_id: hypr_state.active_id,
        laptop_ws_id: hypr_state.laptop_ws_id,
        dual_active: hypr_state.dual_active,
        workspaces: hypr_state.workspaces,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pick_primary_monitor_prefers_laptop_panel_over_virtual_and_hdmi() {
        let monitors = vec![
            MonitorInfo {
                name: VIRTUAL_OUTPUT_NAME.to_owned(),
                width: 1280,
                height: 720,
                active_ws: 1,
            },
            MonitorInfo {
                name: "HDMI-A-1".to_owned(),
                width: 1920,
                height: 1080,
                active_ws: 3,
            },
            MonitorInfo {
                name: "eDP-1".to_owned(),
                width: 1366,
                height: 768,
                active_ws: 2,
            },
        ];

        assert_eq!(pick_primary_monitor(&monitors).map(|m| m.name.as_str()), Some("eDP-1"));
        assert_eq!(find_virtual_monitor(&monitors).map(|m| m.active_ws), Some(1));
    }

    #[test]
    fn pick_primary_monitor_skips_headless_when_no_edp_exists() {
        let monitors = vec![
            MonitorInfo {
                name: "HEADLESS-2".to_owned(),
                width: 1280,
                height: 720,
                active_ws: 4,
            },
            MonitorInfo {
                name: "DP-1".to_owned(),
                width: 2560,
                height: 1440,
                active_ws: 1,
            },
        ];

        assert_eq!(pick_primary_monitor(&monitors).map(|m| m.name.as_str()), Some("DP-1"));
        assert!(find_virtual_monitor(&monitors).is_none());
    }
}

