use axum::{Json, extract::State};
use serde::{Deserialize, Serialize};
use std::{path::PathBuf, sync::Arc, time::Duration};
use tokio::process::Command;

use crate::{
    config::home_dir,
    env_detect::detect_wayland_env,
    error::AppError,
    state::{AppState, VIRTUAL_OUTPUT_NAME},
};

#[derive(Debug, Default, Deserialize)]
struct HyprWorkspaceRaw {
    id: i32,
    #[serde(default)]
    name: String,
    #[serde(default)]
    monitor: String,
    #[serde(default)]
    windows: u32,
    #[serde(default)]
    lastwindow: String,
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

#[derive(Debug, Clone, Default, Deserialize)]
struct HyprClientWorkspaceRef {
    id: i32,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct HyprClientRaw {
    #[serde(default)]
    pub address: String,
    #[serde(default)]
    pub class: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub at: [i32; 2],
    #[serde(default)]
    pub size: [i32; 2],
    #[serde(default)]
    pub floating: bool,
    #[serde(default)]
    pub fullscreen: i32,
    #[serde(default, rename = "fullscreenClient")]
    pub fullscreen_client: i32,
    #[serde(default)]
    workspace: HyprClientWorkspaceRef,
}

#[derive(Debug, Deserialize)]
struct HyprIntOptionRaw {
    #[serde(default)]
    int: i32,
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
    #[serde(default)]
    x: i32,
    #[serde(default)]
    y: i32,
    #[serde(rename = "activeWorkspace")]
    active_workspace: HyprMonitorWorkspaceRef,
}

#[derive(Debug, Clone)]
pub struct MonitorInfo {
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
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
    pub laptop_ws_title: String,
    pub phone_ws_title: String,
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
    pub laptop_ws_title: String,
    pub phone_ws_title: String,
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

    let out = tokio::time::timeout(
        Duration::from_secs(4),
        cmd.kill_on_drop(true).output(),
    )
    .await
    .map_err(|_| AppError::Internal("hyprctl timed out".to_owned()))??;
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
            x: m.x,
            y: m.y,
            active_ws: m.active_workspace.id,
        })
        .collect()
}

async fn read_workspaces_raw() -> Vec<HyprWorkspaceRaw> {
    let Ok(raw) = run_hyprctl(&["workspaces", "-j"]).await else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<HyprWorkspaceRaw>>(&raw).unwrap_or_default()
}

async fn read_clients() -> Vec<HyprClientRaw> {
    let Ok(raw) = run_hyprctl(&["clients", "-j"]).await else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<HyprClientRaw>>(&raw).unwrap_or_default()
}

pub async fn read_no_warps() -> bool {
    let Ok(raw) = run_hyprctl(&["getoption", "cursor:no_warps", "-j"]).await else {
        return false;
    };
    serde_json::from_str::<HyprIntOptionRaw>(&raw)
        .map(|o| o.int != 0)
        .unwrap_or(false)
}

fn no_warps_restore_cmd(orig: bool) -> &'static str {
    if orig {
        "keyword cursor:no_warps true"
    } else {
        "keyword cursor:no_warps false"
    }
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

/// Short human-readable label for a window (used in Dual slot map & toasts).
pub fn format_window_label(class: &str, title: &str) -> String {
    let raw_c = class.trim();
    let nice_c = raw_c
        .strip_suffix("-browser")
        .unwrap_or(raw_c)
        .rsplit('.')
        .next()
        .unwrap_or(raw_c)
        .trim();
    let t = title.trim();
    let short_title: String = if t.chars().count() > 26 {
        let mut s: String = t.chars().take(25).collect();
        s.push('…');
        s
    } else {
        t.to_owned()
    };
    if nice_c.is_empty() && short_title.is_empty() {
        return "Kosong".to_owned();
    }
    if short_title.is_empty() {
        return nice_c.to_owned();
    }
    let norm = |s: &str| {
        s.chars()
            .filter(|ch| ch.is_alphanumeric())
            .flat_map(char::to_lowercase)
            .collect::<String>()
    };
    if nice_c.is_empty() || norm(&short_title).contains(&norm(nice_c)) {
        return short_title;
    }
    format!("{nice_c} · {short_title}")
}

/// Return the active/last window sitting on `target_ws`, preferring `last_addr` when present.
fn pick_window_on_workspace(
    clients: &[HyprClientRaw],
    target_ws: i32,
    last_addr: Option<&str>,
) -> Option<HyprClientRaw> {
    if let Some(addr) = last_addr.filter(|a| !a.is_empty() && *a != "0x0")
        && let Some(found) = clients
            .iter()
            .find(|c| c.workspace.id == target_ws && c.address == addr)
    {
        return Some(found.clone());
    }
    clients
        .iter()
        .find(|c| c.workspace.id == target_ws && !c.address.is_empty())
        .cloned()
}

/// Resolve the target window for keyboard/window actions without stealing laptop focus in Dual mode.
pub(crate) async fn resolve_target_window(
    vmon: Option<&MonitorInfo>,
) -> Option<HyprClientRaw> {
    if let Some(vm) = vmon {
        let (ws_list, clients) = tokio::join!(read_workspaces_raw(), read_clients());
        let last_addr = ws_list
            .iter()
            .find(|w| w.id == vm.active_ws)
            .map(|w| w.lastwindow.as_str());
        return pick_window_on_workspace(&clients, vm.active_ws, last_addr);
    }

    let raw = run_hyprctl(&["activewindow", "-j"]).await.ok()?;
    let win: HyprActiveWindowRaw = serde_json::from_str(&raw).ok()?;
    if win.address.is_empty() {
        return None;
    }
    Some(HyprClientRaw {
        address: win.address,
        class: win.class,
        title: win.title,
        fullscreen: win.fullscreen,
        fullscreen_client: win.fullscreen_client,
        ..Default::default()
    })
}

/// Return a centered `(x, y)` inside `mon` only if a floating window drifted outside visible bounds.
pub fn compute_clamped_floating_pos(
    win_x: i32,
    win_y: i32,
    win_w: i32,
    win_h: i32,
    mon: &MonitorInfo,
) -> Option<(i32, i32)> {
    let min_x = mon.x;
    let max_x = mon.x + (mon.width as i32) - 80;
    let min_y = mon.y;
    let max_y = mon.y + (mon.height as i32) - 80;

    let out_of_bounds = win_x + win_w < min_x + 80
        || win_x > max_x
        || win_y + win_h < min_y + 40
        || win_y > max_y;

    if !out_of_bounds {
        return None;
    }

    let safe_w = win_w.clamp(120, (mon.width as i32).max(120));
    let safe_h = win_h.clamp(80, (mon.height as i32).max(80));
    let cx = mon.x + ((mon.width as i32 - safe_w) / 2).max(10);
    let cy = mon.y + ((mon.height as i32 - safe_h) / 2).max(40);
    Some((cx, cy))
}

/// Rescue any floating windows that drifted off-screen after monitor hotplug / workspace moves.
pub async fn clamp_floating_windows() {
    let (monitors, ws_list, clients) =
        tokio::join!(read_monitors(), read_workspaces_raw(), read_clients());
    if monitors.is_empty() || clients.is_empty() {
        return;
    }
    let primary = pick_primary_monitor(&monitors);
    for client in clients {
        if !client.floating || client.address.is_empty() || client.workspace.id <= 0 {
            continue;
        }
        let owner = ws_list
            .iter()
            .find(|w| w.id == client.workspace.id)
            .and_then(|w| monitors.iter().find(|m| m.name == w.monitor))
            .or(primary);
        let Some(mon) = owner else {
            continue;
        };
        if let Some((cx, cy)) =
            compute_clamped_floating_pos(client.at[0], client.at[1], client.size[0], client.size[1], mon)
        {
            let spec = format!("exact {cx} {cy},address:{}", client.address);
            let _ = run_hyprctl(&["dispatch", "movewindowpixel", &spec]).await;
        }
    }
}

/// Move workspace `target_ws` onto `kuroko-phone` and activate it atomically without stealing laptop focus or warping the cursor.
pub async fn switch_phone_workspace(target_ws: i32) -> Result<(), AppError> {
    let (monitors, ws_list) = tokio::join!(read_monitors(), read_workspaces_raw());
    let primary = pick_primary_monitor(&monitors);
    if let Some(pm) = primary
        && pm.active_ws == target_ws
    {
        return Err(AppError::BadRequest(format!(
            "WS {target_ws} sedang dipakai Laptop"
        )));
    }
    let primary_name = primary
        .map(|m| m.name.clone())
        .unwrap_or_else(|| "eDP-1".to_owned());
    let ws_exists = ws_list.iter().any(|w| w.id == target_ws);
    let orig_no_warps = read_no_warps().await;
    let restore_cmd = no_warps_restore_cmd(orig_no_warps);

    let move_cmd = if ws_exists {
        format!("dispatch moveworkspacetomonitor {target_ws} {VIRTUAL_OUTPUT_NAME} ; ")
    } else {
        String::new()
    };
    let batch = format!(
        "keyword cursor:no_warps true ; {move_cmd}dispatch focusmonitor {VIRTUAL_OUTPUT_NAME} ; dispatch workspace {target_ws} ; dispatch focusmonitor {primary_name} ; {restore_cmd}"
    );
    if let Err(err) = run_hyprctl(&["--batch", &batch]).await {
        let _ = run_hyprctl(&["keyword", "cursor:no_warps", if orig_no_warps { "true" } else { "false" }]).await;
        return Err(err);
    }
    clamp_floating_windows().await;
    Ok(())
}

/// Rescue every workspace from `kuroko-phone` back to the primary laptop monitor, remove `kuroko-phone`,
/// preserve the laptop's active workspace, and re-center any off-screen floating windows.
pub async fn rescue_and_remove_virtual_output() -> bool {
    let monitors = read_monitors().await;
    let has_virtual = find_virtual_monitor(&monitors).is_some();
    if !has_virtual {
        return false;
    }

    let primary = pick_primary_monitor(&monitors).cloned();
    let orig_no_warps = read_no_warps().await;

    if let Some(pm) = &primary {
        let ws_list = read_workspaces_raw().await;
        let mut cmds = vec!["keyword cursor:no_warps true".to_owned()];
        for ws in ws_list {
            if ws.id > 0 && ws.monitor == VIRTUAL_OUTPUT_NAME {
                cmds.push(format!(
                    "dispatch moveworkspacetomonitor {} {}",
                    ws.id, pm.name
                ));
            }
        }
        cmds.push(format!("dispatch focusmonitor {}", pm.name));
        if pm.active_ws > 0 {
            cmds.push(format!("dispatch workspace {}", pm.active_ws));
        }
        cmds.push(no_warps_restore_cmd(orig_no_warps).to_owned());
        let _ = run_hyprctl(&["--batch", &cmds.join(" ; ")]).await;
    }

    let _ = run_hyprctl(&["output", "remove", VIRTUAL_OUTPUT_NAME]).await;
    tokio::time::sleep(Duration::from_millis(180)).await;

    if let Some(pm) = &primary {
        let restore_ws = if pm.active_ws > 0 {
            format!(
                "keyword cursor:no_warps true ; dispatch focusmonitor {} ; dispatch workspace {} ; {}",
                pm.name,
                pm.active_ws,
                no_warps_restore_cmd(orig_no_warps)
            )
        } else {
            format!(
                "keyword cursor:no_warps true ; dispatch focusmonitor {} ; {}",
                pm.name,
                no_warps_restore_cmd(orig_no_warps)
            )
        };
        let _ = run_hyprctl(&["--batch", &restore_ws]).await;
    }

    clamp_floating_windows().await;
    true
}

/// Pick the best workspace ID (1..=10) for the virtual phone display that isn't active on the laptop.
/// Prefers an occupied workspace (with visible windows) so Dual opens with real content instead of a blank screen.
pub async fn pick_initial_phone_workspace(laptop_ws: i32) -> i32 {
    let ws_list = read_workspaces_raw().await;
    let mut occupied: Vec<i32> = ws_list
        .iter()
        .filter(|w| w.id > 0 && w.id <= 10 && w.id != laptop_ws && w.windows > 0)
        .map(|w| w.id)
        .collect();
    occupied.sort_unstable();
    if let Some(&first_occ) = occupied.first() {
        return first_occ;
    }

    let mut existing: Vec<i32> = ws_list
        .iter()
        .filter(|w| w.id > 0 && w.id <= 10 && w.id != laptop_ws)
        .map(|w| w.id)
        .collect();
    existing.sort_unstable();
    if let Some(&first_existing) = existing.first() {
        return first_existing;
    }

    (1..=10).find(|&n| n != laptop_ws).unwrap_or(2)
}

/// Trigger voice dictation in the focused CLI agent (F5) via configured hook or universal Hyprland sendshortcut.
pub async fn trigger_voice_hotkey(custom_cmd: Option<&str>, target_addr: Option<&str>) {
    let wenv = detect_wayland_env();

    if let Some(addr) = target_addr.filter(|a| !a.is_empty()) {
        let chord = format!(", F5, address:{addr}");
        let _ = run_hyprctl(&["dispatch", "sendshortcut", &chord]).await;
        return;
    }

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
    let (active_raw, ws_list, win_raw, monitors, clients) = tokio::join!(
        run_hyprctl(&["activeworkspace", "-j"]),
        read_workspaces_raw(),
        run_hyprctl(&["activewindow", "-j"]),
        read_monitors(),
        read_clients(),
    );

    let active_ws: HyprWorkspaceRaw =
        serde_json::from_str(&active_raw?).unwrap_or(HyprWorkspaceRaw {
            id: 1,
            name: "1".to_owned(),
            ..Default::default()
        });

    let mut workspaces: Vec<WorkspaceItem> = ws_list
        .iter()
        .filter(|w| w.id > 0)
        .map(|w| WorkspaceItem {
            id: w.id,
            name: w.name.clone(),
            windows: w.windows,
            last_title: w.lastwindowtitle.clone(),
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

    let ws_label = |ws_id: i32| -> String {
        let last_addr = ws_list
            .iter()
            .find(|w| w.id == ws_id)
            .map(|w| w.lastwindow.as_str());
        pick_window_on_workspace(&clients, ws_id, last_addr)
            .map(|c| format_window_label(&c.class, &c.title))
            .unwrap_or_else(|| "Kosong".to_owned())
    };

    let laptop_ws_title = laptop_ws_id.map(ws_label).unwrap_or_default();
    let phone_ws_title = if dual_active {
        ws_label(active_id)
    } else {
        String::new()
    };

    Ok(HyprStateResponse {
        active_id,
        laptop_ws_id,
        laptop_ws_title,
        phone_ws_title,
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

/// Launch a command on the phone's workspace silently in Dual mode so laptop focus stays intact.
async fn launch_on_target(
    vmon: Option<&MonitorInfo>,
    binds: &[HyprBindRaw],
    desc_needle: &str,
    fallback_cmd: &str,
) -> Result<(), AppError> {
    if let Some(vm) = vmon
        && vm.active_ws > 0
    {
        let cmd = find_bind_by_desc(binds, desc_needle)
            .filter(|b| b.dispatcher == "exec" && !b.arg.is_empty())
            .map(|b| b.arg.as_str())
            .unwrap_or(fallback_cmd);
        let arg = format!("[workspace {} silent] {cmd}", vm.active_ws);
        run_hyprctl(&["dispatch", "exec", &arg]).await?;
        return Ok(());
    }

    dispatch_bind_or_fallback(binds, desc_needle, "exec", fallback_cmd).await
}

/// Temporarily focus `kuroko-phone` to run a monitor-relative dispatcher, then immediately restore laptop focus.
async fn run_on_phone_monitor_preserving_laptop(
    pmon: Option<&MonitorInfo>,
    dispatcher: &str,
    arg: Option<&str>,
) -> Result<(), AppError> {
    let primary_name = pmon
        .map(|m| m.name.as_str())
        .unwrap_or("eDP-1");
    let orig_no_warps = read_no_warps().await;
    let action_cmd = match arg {
        Some(a) if !a.is_empty() => format!("dispatch {dispatcher} {a}"),
        _ => format!("dispatch {dispatcher}"),
    };
    let batch = format!(
        "keyword cursor:no_warps true ; dispatch focusmonitor {VIRTUAL_OUTPUT_NAME} ; {action_cmd} ; dispatch focusmonitor {primary_name} ; {}",
        no_warps_restore_cmd(orig_no_warps)
    );
    run_hyprctl(&["--batch", &batch]).await?;
    Ok(())
}

fn format_window_dispatch_batch(
    target_addr: &str,
    dispatcher: &str,
    arg: Option<&str>,
    primary_name: Option<&str>,
    primary_ws: Option<i32>,
    orig_no_warps: bool,
) -> String {
    let action_cmd = match arg {
        Some(a) if !a.is_empty() => format!("dispatch {dispatcher} {a}"),
        _ => format!("dispatch {dispatcher}"),
    };
    let restore = match (primary_name, primary_ws) {
        (Some(name), Some(ws)) if ws > 0 => {
            format!(" ; dispatch focusmonitor {name} ; dispatch workspace {ws}")
        }
        (Some(name), _) => format!(" ; dispatch focusmonitor {name}"),
        _ => String::new(),
    };
    format!(
        "keyword cursor:no_warps true ; dispatch focuswindow address:{target_addr} ; {action_cmd}{restore} ; {}",
        no_warps_restore_cmd(orig_no_warps)
    )
}

/// Run dispatchers that ignore `,address:<addr>` (e.g. `fullscreen`, `fullscreenstate`) strictly on `target_addr`
/// while restoring the laptop monitor focus, workspace, and cursor warp setting.
async fn run_on_window_preserving_laptop(
    pmon: Option<&MonitorInfo>,
    target_addr: &str,
    dispatcher: &str,
    arg: Option<&str>,
) -> Result<(), AppError> {
    let orig_no_warps = read_no_warps().await;
    let batch = format_window_dispatch_batch(
        target_addr,
        dispatcher,
        arg,
        pmon.map(|m| m.name.as_str()),
        pmon.map(|m| m.active_ws),
        orig_no_warps,
    );
    run_hyprctl(&["--batch", &batch]).await?;
    Ok(())
}

fn is_dangerous_bind(b: &HyprBindRaw) -> bool {
    let disp = b.dispatcher.to_lowercase();
    let desc = b.description.to_lowercase();
    let arg = b.arg.to_lowercase();
    disp == "exit"
        || desc.contains("kill hyprland")
        || desc.contains("logout")
        || arg.contains("logout")
        || arg.contains("poweroff")
        || arg.contains("reboot")
        || arg.contains("shutdown")
        || arg.contains("halt")
        || arg.contains("suspend")
        || arg.contains("hibernate")
        || arg.contains("terminate-session")
        || arg.contains("terminate-user")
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
            | "xterm"
            | "konsole"
            | "gnome-terminal"
            | "st-256color"
            | "rio"
            | "xfce4-terminal"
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
    let occupied: std::collections::HashSet<i32> = read_workspaces_raw()
        .await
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
    let _op = state.vnc_op_lock.lock().await;
    let monitors = read_monitors().await;
    let vmon = find_virtual_monitor(&monitors).cloned();
    let pmon = pick_primary_monitor(&monitors).cloned();

    let label = match payload.action.as_str() {
        "ws_next" => {
            if let Some(vm) = &vmon {
                let laptop_ws = pmon.as_ref().map(|m| m.active_ws).unwrap_or(-1);
                let target = find_adjacent_phone_ws(vm.active_ws.max(1), laptop_ws, 1).await;
                switch_phone_workspace(target).await?;
                format!("HP → WS {target}")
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
                format!("HP → WS {target}")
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
                format!("HP → WS baru ({target})")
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
                    format!("WS {num} sedang dipakai Laptop — buka Dual ▾ untuk tukar")
                } else {
                    switch_phone_workspace(num).await?;
                    format!("HP → WS {num}")
                }
            } else {
                let arg = num.to_string();
                run_hyprctl(&["dispatch", "workspace", &arg]).await?;
                format!("WS {num}")
            }
        }
        "swap_screens" => {
            if let (Some(pm), Some(vm)) = (&pmon, &vmon) {
                let orig_no_warps = read_no_warps().await;
                let batch = format!(
                    "keyword cursor:no_warps true ; dispatch swapactiveworkspaces {} {VIRTUAL_OUTPUT_NAME} ; dispatch focusmonitor {} ; {}",
                    pm.name,
                    pm.name,
                    no_warps_restore_cmd(orig_no_warps)
                );
                run_hyprctl(&["--batch", &batch]).await?;
                clamp_floating_windows().await;
                format!(
                    "Ditukar · Laptop: WS {} · HP: WS {}",
                    vm.active_ws, pm.active_ws
                )
            } else {
                "Aktifkan mode Dual dulu".to_owned()
            }
        }
        "push_to_laptop" => {
            if let (Some(pm), Some(vm)) = (&pmon, &vmon)
                && pm.active_ws > 0
            {
                if let Some(win) = resolve_target_window(Some(vm)).await {
                    let app_name = format_window_label(&win.class, &win.title);
                    if win.fullscreen != 0 || win.fullscreen_client != 0 {
                        let _ = run_on_window_preserving_laptop(
                            pmon.as_ref(),
                            &win.address,
                            "fullscreenstate",
                            Some("0 0"),
                        )
                        .await;
                    }
                    let move_spec = format!("{},address:{}", pm.active_ws, win.address);
                    run_hyprctl(&["dispatch", "movetoworkspacesilent", &move_spec]).await?;
                    clamp_floating_windows().await;
                    format!("{app_name} → Laptop (WS {})", pm.active_ws)
                } else {
                    "Tidak ada window di HP untuk dikirim".to_owned()
                }
            } else {
                "Aktifkan mode Dual dulu".to_owned()
            }
        }
        "pull_from_laptop" => {
            if let (Some(pm), Some(vm)) = (&pmon, &vmon)
                && vm.active_ws > 0
            {
                let (ws_list, clients) = tokio::join!(read_workspaces_raw(), read_clients());
                let last_addr = ws_list
                    .iter()
                    .find(|w| w.id == pm.active_ws)
                    .map(|w| w.lastwindow.as_str());
                if let Some(win) = pick_window_on_workspace(&clients, pm.active_ws, last_addr) {
                    let app_name = format_window_label(&win.class, &win.title);
                    if win.fullscreen != 0 || win.fullscreen_client != 0 {
                        let _ = run_on_window_preserving_laptop(
                            pmon.as_ref(),
                            &win.address,
                            "fullscreenstate",
                            Some("0 0"),
                        )
                        .await;
                    }
                    let move_spec = format!("{},address:{}", vm.active_ws, win.address);
                    run_hyprctl(&["dispatch", "movetoworkspacesilent", &move_spec]).await?;
                    clamp_floating_windows().await;
                    format!("{app_name} → HP (WS {})", vm.active_ws)
                } else {
                    "Tidak ada window di Laptop untuk ditarik".to_owned()
                }
            } else {
                "Aktifkan mode Dual dulu".to_owned()
            }
        }
        "move_ws_next" => {
            if let Some(vm) = &vmon {
                let laptop_ws = pmon.as_ref().map(|m| m.active_ws).unwrap_or(-1);
                let target = find_adjacent_phone_ws(vm.active_ws.max(1), laptop_ws, 1).await;
                if let Some(win) = resolve_target_window(Some(vm)).await {
                    let move_spec = format!("{target},address:{}", win.address);
                    run_hyprctl(&["dispatch", "movetoworkspacesilent", &move_spec]).await?;
                    switch_phone_workspace(target).await?;
                    format!("Pindah {} → WS {target}", format_window_label(&win.class, &win.title))
                } else {
                    "Tidak ada window di HP".to_owned()
                }
            } else {
                run_hyprctl(&["dispatch", "movetoworkspace", "r+1"]).await?;
                "Pindah jendela → kanan".to_owned()
            }
        }
        "move_ws_prev" => {
            if let Some(vm) = &vmon {
                let laptop_ws = pmon.as_ref().map(|m| m.active_ws).unwrap_or(-1);
                let target = find_adjacent_phone_ws(vm.active_ws.max(1), laptop_ws, -1).await;
                if let Some(win) = resolve_target_window(Some(vm)).await {
                    let move_spec = format!("{target},address:{}", win.address);
                    run_hyprctl(&["dispatch", "movetoworkspacesilent", &move_spec]).await?;
                    switch_phone_workspace(target).await?;
                    format!("Pindah {} → WS {target}", format_window_label(&win.class, &win.title))
                } else {
                    "Tidak ada window di HP".to_owned()
                }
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
            if let Some(vm) = &vmon {
                let laptop_ws = pmon.as_ref().map(|m| m.active_ws).unwrap_or(-1);
                if let Some(win) = resolve_target_window(Some(vm)).await {
                    let app_name = format_window_label(&win.class, &win.title);
                    if num == laptop_ws && (win.fullscreen != 0 || win.fullscreen_client != 0) {
                        let _ = run_on_window_preserving_laptop(
                            pmon.as_ref(),
                            &win.address,
                            "fullscreenstate",
                            Some("0 0"),
                        )
                        .await;
                    }
                    let move_spec = format!("{num},address:{}", win.address);
                    run_hyprctl(&["dispatch", "movetoworkspacesilent", &move_spec]).await?;
                    if num == laptop_ws {
                        clamp_floating_windows().await;
                        format!("{app_name} → Laptop (WS {num})")
                    } else {
                        switch_phone_workspace(num).await?;
                        format!("Pindah {app_name} → WS {num}")
                    }
                } else {
                    "Tidak ada window di HP".to_owned()
                }
            } else {
                let arg = num.to_string();
                run_hyprctl(&["dispatch", "movetoworkspace", &arg]).await?;
                format!("Pindah jendela → WS {num}")
            }
        }
        "move_ws_empty" => {
            if let Some(vm) = &vmon {
                let laptop_ws = pmon.as_ref().map(|m| m.active_ws).unwrap_or(-1);
                let target = find_empty_phone_ws(laptop_ws).await;
                if let Some(win) = resolve_target_window(Some(vm)).await {
                    let move_spec = format!("{target},address:{}", win.address);
                    run_hyprctl(&["dispatch", "movetoworkspacesilent", &move_spec]).await?;
                    switch_phone_workspace(target).await?;
                    format!("Pindah {} → WS {target}", format_window_label(&win.class, &win.title))
                } else {
                    "Tidak ada window di HP".to_owned()
                }
            } else {
                run_hyprctl(&["dispatch", "movetoworkspace", "empty"]).await?;
                "Pindah jendela → baru".to_owned()
            }
        }
        "focus_left" => {
            if vmon.is_some() {
                run_on_phone_monitor_preserving_laptop(pmon.as_ref(), "movefocus", Some("l")).await?;
            } else {
                run_hyprctl(&["dispatch", "movefocus", "l"]).await?;
            }
            "Fokus kiri".to_owned()
        }
        "focus_right" => {
            if vmon.is_some() {
                run_on_phone_monitor_preserving_laptop(pmon.as_ref(), "movefocus", Some("r")).await?;
            } else {
                run_hyprctl(&["dispatch", "movefocus", "r"]).await?;
            }
            "Fokus kanan".to_owned()
        }
        "focus_up" => {
            if vmon.is_some() {
                run_on_phone_monitor_preserving_laptop(pmon.as_ref(), "movefocus", Some("u")).await?;
            } else {
                run_hyprctl(&["dispatch", "movefocus", "u"]).await?;
            }
            "Fokus atas".to_owned()
        }
        "focus_down" => {
            if vmon.is_some() {
                run_on_phone_monitor_preserving_laptop(pmon.as_ref(), "movefocus", Some("d")).await?;
            } else {
                run_hyprctl(&["dispatch", "movefocus", "d"]).await?;
            }
            "Fokus bawah".to_owned()
        }
        "cycle_window" => {
            if vmon.is_some() {
                run_on_phone_monitor_preserving_laptop(pmon.as_ref(), "cyclenext", None).await?;
            } else {
                run_hyprctl(&["dispatch", "cyclenext"]).await?;
            }
            "Ganti jendela".to_owned()
        }
        "fullscreen" => {
            if let Some(vm) = &vmon {
                if let Some(win) = resolve_target_window(Some(vm)).await {
                    run_on_window_preserving_laptop(
                        pmon.as_ref(),
                        &win.address,
                        "fullscreen",
                        Some("0"),
                    )
                    .await?;
                }
            } else {
                run_hyprctl(&["dispatch", "fullscreen", "0"]).await?;
            }
            "Fullscreen".to_owned()
        }
        "fake_fullscreen" => {
            if let Some(vm) = &vmon {
                if let Some(win) = resolve_target_window(Some(vm)).await {
                    let target = if win.fullscreen == 0 && win.fullscreen_client == 2 {
                        "0 0"
                    } else {
                        "0 2"
                    };
                    run_on_window_preserving_laptop(
                        pmon.as_ref(),
                        &win.address,
                        "fullscreenstate",
                        Some(target),
                    )
                    .await?;
                }
            } else {
                let win = resolve_target_window(None).await.unwrap_or_default();
                let target = if win.fullscreen == 0 && win.fullscreen_client == 2 {
                    "0 0"
                } else {
                    "0 2"
                };
                run_hyprctl(&["dispatch", "fullscreenstate", target]).await?;
            }
            "Fullscreen dalam window".to_owned()
        }
        "dpms_toggle" => {
            run_hyprctl(&["dispatch", "dpms", "toggle"]).await?;
            "Toggle layar laptop".to_owned()
        }
        "toggle_floating" => {
            if let Some(vm) = &vmon {
                if let Some(win) = resolve_target_window(Some(vm)).await {
                    let arg = format!("address:{}", win.address);
                    run_hyprctl(&["dispatch", "togglefloating", &arg]).await?;
                }
            } else {
                run_hyprctl(&["dispatch", "togglefloating"]).await?;
            }
            "Toggle floating".to_owned()
        }
        "scratchpad" => {
            if vmon.is_some() {
                run_on_phone_monitor_preserving_laptop(pmon.as_ref(), "togglespecialworkspace", None).await?;
            } else {
                run_hyprctl(&["dispatch", "togglespecialworkspace"]).await?;
            }
            "Scratchpad".to_owned()
        }
        "close_window" => {
            if let Some(vm) = &vmon {
                if let Some(win) = resolve_target_window(Some(vm)).await {
                    let arg = format!("address:{}", win.address);
                    run_hyprctl(&["dispatch", "closewindow", &arg]).await?;
                    format!("Tutup {}", format_window_label(&win.class, &win.title))
                } else {
                    "Tidak ada window di HP".to_owned()
                }
            } else {
                let binds = read_live_binds().await;
                dispatch_bind_or_fallback(&binds, "close focused window", "killactive", "").await?;
                "Tutup jendela".to_owned()
            }
        }
        "open_terminal" => {
            let binds = read_live_binds().await;
            launch_on_target(vmon.as_ref(), &binds, "terminal emulator", "kitty").await?;
            "Buka terminal".to_owned()
        }
        "open_browser" => {
            let binds = read_live_binds().await;
            launch_on_target(vmon.as_ref(), &binds, "web browser", "chromium").await?;
            "Buka browser".to_owned()
        }
        "open_editor" => {
            let binds = read_live_binds().await;
            launch_on_target(vmon.as_ref(), &binds, "text editor", "code").await?;
            "Buka editor".to_owned()
        }
        "open_files" => {
            let binds = read_live_binds().await;
            launch_on_target(vmon.as_ref(), &binds, "file explorer", "dolphin").await?;
            "Buka file manager".to_owned()
        }
        "app_launcher" => {
            let binds = read_live_binds().await;
            launch_on_target(vmon.as_ref(), &binds, "application finder", "rofi -show drun")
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
            let target_addr = if vmon.is_some() {
                resolve_target_window(vmon.as_ref()).await.map(|w| w.address)
            } else {
                None
            };
            trigger_voice_hotkey(state.config.voice_trigger_cmd.as_deref(), target_addr.as_deref()).await;
            "Voice (F5)".to_owned()
        }
        "show_tmux" => {
            let raw = payload.arg.as_deref().unwrap_or("vibe");
            let session = crate::routes::terminal::validate_session_name(raw)?;
            let exec_cmd = if let Some(vm) = &vmon
                && vm.active_ws > 0
            {
                format!(
                    "[workspace {} silent] kitty --title 'agy ({session})' -e tmux new-session -A -s {session}",
                    vm.active_ws
                )
            } else {
                format!("kitty --title 'agy ({session})' -e tmux new-session -A -s {session}")
            };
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
                .stderr(std::process::Stdio::null())
                .kill_on_drop(true);
            if let Some(wd) = &wenv.wayland_display {
                copy_cmd.env("WAYLAND_DISPLAY", wd);
            }
            let mut child = copy_cmd
                .spawn()
                .map_err(|e| AppError::Internal(format!("wl-copy unavailable: {e}")))?;
            let copy_res = tokio::time::timeout(Duration::from_secs(2), async {
                if let Some(mut stdin) = child.stdin.take() {
                    use tokio::io::AsyncWriteExt;
                    stdin.write_all(text.as_bytes()).await?;
                    drop(stdin);
                }
                child.wait().await
            })
            .await;
            match copy_res {
                Ok(Ok(status)) if status.success() => {}
                Ok(Ok(status)) => {
                    return Err(AppError::Internal(format!(
                        "wl-copy failed (status={status})"
                    )));
                }
                Ok(Err(e)) => {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    return Err(AppError::Internal(format!("wl-copy write failed: {e}")));
                }
                Err(_) => {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    return Err(AppError::Internal("wl-copy timed out".to_owned()));
                }
            }

            if let Some(win) = resolve_target_window(vmon.as_ref()).await {
                let paste_chord = if is_terminal_class(&win.class) {
                    format!("CTRL SHIFT, V, address:{}", win.address)
                } else {
                    format!("CTRL, V, address:{}", win.address)
                };
                tokio::time::sleep(Duration::from_millis(60)).await;
                run_hyprctl(&["dispatch", "sendshortcut", &paste_chord]).await?;
                "Terkirim ke layar".to_owned()
            } else {
                "Tidak ada window aktif".to_owned()
            }
        }
        "send_key" => {
            let key = payload.arg.as_deref().unwrap_or("Return");
            let win = resolve_target_window(vmon.as_ref()).await.unwrap_or_default();

            if key == "clear_prompt" {
                if !win.address.is_empty() {
                    if is_terminal_class(&win.class) {
                        let _ = run_hyprctl(&[
                            "dispatch",
                            "sendshortcut",
                            &format!("CTRL, E, address:{}", win.address),
                        ])
                        .await;
                        tokio::time::sleep(Duration::from_millis(30)).await;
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
                        tokio::time::sleep(Duration::from_millis(30)).await;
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
        laptop_ws_title: String::new(),
        phone_ws_title: String::new(),
        dual_active: false,
        active_title: String::new(),
        workspaces: Vec::new(),
    });

    Ok(Json(HyprActionResponse {
        ok: true,
        label,
        active_id: hypr_state.active_id,
        laptop_ws_id: hypr_state.laptop_ws_id,
        laptop_ws_title: hypr_state.laptop_ws_title,
        phone_ws_title: hypr_state.phone_ws_title,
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
                x: 5000,
                y: 0,
                active_ws: 1,
            },
            MonitorInfo {
                name: "HDMI-A-1".to_owned(),
                width: 1920,
                height: 1080,
                x: 1366,
                y: 0,
                active_ws: 3,
            },
            MonitorInfo {
                name: "eDP-1".to_owned(),
                width: 1366,
                height: 768,
                x: 0,
                y: 0,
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
                x: 5000,
                y: 0,
                active_ws: 4,
            },
            MonitorInfo {
                name: "DP-1".to_owned(),
                width: 2560,
                height: 1440,
                x: 0,
                y: 0,
                active_ws: 1,
            },
        ];

        assert_eq!(pick_primary_monitor(&monitors).map(|m| m.name.as_str()), Some("DP-1"));
        assert!(find_virtual_monitor(&monitors).is_none());
    }

    #[test]
    fn clamps_offscreen_floating_windows_into_owner_monitor() {
        let laptop = MonitorInfo {
            name: "eDP-1".to_owned(),
            width: 1366,
            height: 768,
            x: 0,
            y: 0,
            active_ws: 1,
        };
        assert_eq!(
            compute_clamped_floating_pos(-4904, 249, 680, 480, &laptop),
            Some((343, 144))
        );
        assert_eq!(
            compute_clamped_floating_pos(120, 90, 680, 480, &laptop),
            None
        );
    }

    #[test]
    fn formats_compact_window_labels() {
        assert_eq!(format_window_label("", ""), "Kosong");
        assert_eq!(format_window_label("kitty", "agy (vibe)"), "kitty · agy (vibe)");
        assert_eq!(
            format_window_label("brave-browser", "Brave Browser"),
            "Brave Browser"
        );
    }

    #[test]
    fn formats_window_dispatch_batch_preserving_laptop_focus() {
        let batch = format_window_dispatch_batch(
            "0xabc123",
            "fullscreen",
            Some("0"),
            Some("eDP-1"),
            Some(2),
            false,
        );
        assert!(batch.contains("dispatch focuswindow address:0xabc123 ; dispatch fullscreen 0"));
        assert!(!batch.contains(",address:"));
        assert!(batch.ends_with("dispatch focusmonitor eDP-1 ; dispatch workspace 2 ; keyword cursor:no_warps false"));

        let restore_true = format_window_dispatch_batch(
            "0xdef456",
            "fullscreenstate",
            Some("0 0"),
            Some("eDP-1"),
            None,
            true,
        );
        assert!(restore_true.ends_with("dispatch focusmonitor eDP-1 ; keyword cursor:no_warps true"));
    }
}

