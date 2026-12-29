use axum::{
    Json,
    extract::{
        Query, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    response::IntoResponse,
};
use bytes::{Bytes, BytesMut};
use futures_util::{SinkExt, StreamExt};
use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use serde::{Deserialize, Serialize};
use std::{
    io::{ErrorKind, Read, Write},
    sync::Arc,
    time::Duration,
};
use tokio::{process::Command, sync::mpsc};
use tracing::{debug, info, warn};

use crate::{error::AppError, state::AppState};

const WS_TERM_PING_INTERVAL: Duration = Duration::from_secs(15);
const WS_TERM_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_TERM_WS_MSG_BYTES: usize = 1024 * 1024;
const MAX_TERM_COALESCE_BYTES: usize = 32 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TmuxSessionInfo {
    pub name: String,
    pub windows: u32,
    pub attached: bool,
    pub last_activity: u64,
}

#[derive(Debug, Serialize)]
pub struct TmuxListResponse {
    pub sessions: Vec<TmuxSessionInfo>,
}

#[derive(Debug, Deserialize)]
pub struct TermWsQuery {
    pub session: Option<String>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "lowercase")]
enum ClientTermMsg {
    Input { data: String },
    Resize { cols: u16, rows: u16 },
    Ping,
}

pub fn validate_session_name(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.len() > 32
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(AppError::BadRequest(
            "Session name must be 1-32 chars [a-zA-Z0-9_-] and not start with '-'".to_owned(),
        ));
    }
    Ok(trimmed.to_owned())
}

fn parse_tmux_sessions(stdout: &str) -> Vec<TmuxSessionInfo> {
    let mut sessions: Vec<TmuxSessionInfo> = stdout
        .lines()
        .filter_map(|line| {
            let mut cols = line.split('\t');
            let name = cols.next()?.trim().to_owned();
            if name.is_empty() {
                return None;
            }
            let windows = cols.next()?.trim().parse::<u32>().ok()?;
            let attached = cols.next()?.trim() != "0";
            let last_activity = cols
                .next()
                .and_then(|s| s.trim().parse::<u64>().ok())
                .unwrap_or(0);
            Some(TmuxSessionInfo {
                name,
                windows,
                attached,
                last_activity,
            })
        })
        .collect();

    // Show live `agy-*` sessions first, then newest activity, then alphabetical tiebreaker
    sessions.sort_by(|a, b| {
        let a_prio = !a.name.starts_with("agy-");
        let b_prio = !b.name.starts_with("agy-");
        a_prio
            .cmp(&b_prio)
            .then_with(|| b.last_activity.cmp(&a.last_activity))
            .then_with(|| a.name.cmp(&b.name))
    });
    sessions
}

pub async fn list_tmux() -> Result<Json<TmuxListResponse>, AppError> {
    let out = tokio::time::timeout(
        Duration::from_secs(4),
        Command::new("tmux")
            .args([
                "list-sessions",
                "-F",
                "#{session_name}\t#{session_windows}\t#{session_attached}\t#{session_activity}",
            ])
            .output(),
    )
    .await
    .map_err(|_| AppError::Internal("tmux list-sessions timed out".to_owned()))??;

    if !out.status.success() {
        return Ok(Json(TmuxListResponse {
            sessions: Vec::new(),
        }));
    }

    let stdout = String::from_utf8_lossy(&out.stdout);
    let sessions = parse_tmux_sessions(&stdout);

    Ok(Json(TmuxListResponse { sessions }))
}

pub async fn ws_terminal(
    State(state): State<Arc<AppState>>,
    Query(query): Query<TermWsQuery>,
    ws: WebSocketUpgrade,
) -> Result<impl IntoResponse, AppError> {
    let session = match query.session.as_deref() {
        Some(raw) if !raw.trim().is_empty() => validate_session_name(raw)?,
        _ => "vibe".to_owned(),
    };
    let cols = query.cols.unwrap_or(80).clamp(20, 300);
    let rows = query.rows.unwrap_or(24).clamp(8, 120);
    let permit = state
        .term_sem
        .clone()
        .try_acquire_owned()
        .map_err(|_| AppError::RateLimited(2))?;

    Ok(ws
        .max_message_size(MAX_TERM_WS_MSG_BYTES)
        .on_upgrade(move |socket| handle_pty_session(socket, state, session, cols, rows, permit)))
}

async fn kill_and_reap(mut child: Box<dyn portable_pty::Child + Send + Sync>) {
    let _ = tokio::task::spawn_blocking(move || {
        let _ = child.kill();
        let _ = child.wait();
    })
    .await;
}

async fn handle_pty_session(
    socket: WebSocket,
    state: Arc<AppState>,
    session: String,
    cols: u16,
    rows: u16,
    _permit: tokio::sync::OwnedSemaphorePermit,
) {
    let pty_system = native_pty_system();
    let pair = match pty_system.openpty(PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    }) {
        Ok(p) => p,
        Err(e) => {
            warn!("openpty failed: {e}");
            return;
        }
    };

    let mut cmd = CommandBuilder::new("tmux");
    cmd.args(["new-session", "-A", "-s", &session]);
    cmd.cwd(&state.config.root_dir);
    cmd.env_remove("TMUX");
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("LANG", "en_US.UTF-8");

    let child = match pair.slave.spawn_command(cmd) {
        Ok(c) => c,
        Err(e) => {
            warn!("failed spawning tmux session {session}: {e}");
            return;
        }
    };
    drop(pair.slave);

    let mut reader = match pair.master.try_clone_reader() {
        Ok(r) => r,
        Err(e) => {
            warn!("pty clone reader failed: {e}");
            kill_and_reap(child).await;
            return;
        }
    };
    // Avoid `portable_pty::UnixMasterWriter`, whose `Drop` impl writes `\n` + `VEOF` (Ctrl+D)
    // and would kill the attached tmux pane/shell when the WebSocket disconnects.
    let mut writer: Box<dyn Write + Send> = {
        #[cfg(unix)]
        {
            use std::os::fd::BorrowedFd;
            let cloned = pair.master.as_raw_fd().and_then(|fd| {
                // SAFETY: `pair.master` is alive and owns `fd` for the duration of this borrow.
                unsafe { BorrowedFd::borrow_raw(fd) }
                    .try_clone_to_owned()
                    .ok()
                    .map(std::fs::File::from)
            });
            match cloned {
                Some(file) => Box::new(file),
                None => {
                    warn!("pty clone writer failed");
                    kill_and_reap(child).await;
                    return;
                }
            }
        }
        #[cfg(not(unix))]
        match pair.master.take_writer() {
            Ok(w) => w,
            Err(e) => {
                warn!("pty take writer failed: {e}");
                kill_and_reap(child).await;
                return;
            }
        }
    };

    let master = Arc::new(std::sync::Mutex::new(pair.master));
    let (out_tx, mut out_rx) = mpsc::channel::<Bytes>(64);
    let (in_tx, mut in_rx) = mpsc::channel::<Vec<u8>>(128);

    let read_handle = tokio::task::spawn_blocking(move || {
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if out_tx.blocking_send(Bytes::copy_from_slice(&buf[..n])).is_err() {
                        break;
                    }
                }
                Err(ref e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
    });

    let write_handle = tokio::task::spawn_blocking(move || {
        while let Some(data) = in_rx.blocking_recv() {
            if writer.write_all(&data).is_err() || writer.flush().is_err() {
                break;
            }
        }
    });

    let (mut ws_tx, mut ws_rx) = socket.split();
    let shutdown = state.shutdown.clone();
    let mut ping_iv = tokio::time::interval(WS_TERM_PING_INTERVAL);
    ping_iv.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    ping_iv.tick().await;
    let mut last_client_rx = tokio::time::Instant::now();
    let reason: &'static str;

    loop {
        tokio::select! {
            _ = shutdown.cancelled() => {
                debug!("terminal ws closing on shutdown");
                reason = "shutdown";
                break;
            }
            _ = ping_iv.tick() => {
                if last_client_rx.elapsed() > WS_TERM_IDLE_TIMEOUT {
                    reason = "client_ping_timeout";
                    break;
                }
                if !matches!(
                    tokio::time::timeout(
                        Duration::from_secs(5),
                        ws_tx.send(Message::Ping(Bytes::from_static(b"t"))),
                    ).await,
                    Ok(Ok(()))
                ) {
                    reason = "ws_ping_failed";
                    break;
                }
            }
            maybe_out = out_rx.recv() => {
                match maybe_out {
                    Some(first) => {
                        let payload = match out_rx.try_recv() {
                            Ok(second) => {
                                let mut merged = BytesMut::with_capacity(
                                    (first.len() + second.len()).min(MAX_TERM_COALESCE_BYTES),
                                );
                                merged.extend_from_slice(&first);
                                merged.extend_from_slice(&second);
                                while merged.len() < MAX_TERM_COALESCE_BYTES {
                                    match out_rx.try_recv() {
                                        Ok(more) => merged.extend_from_slice(&more),
                                        Err(_) => break,
                                    }
                                }
                                merged.freeze()
                            }
                            Err(_) => first,
                        };
                        if !matches!(
                            tokio::time::timeout(
                                Duration::from_secs(10),
                                ws_tx.send(Message::Binary(payload)),
                            ).await,
                            Ok(Ok(()))
                        ) {
                            reason = "ws_send_failed";
                            break;
                        }
                    }
                    None => {
                        reason = "pty_eof";
                        break;
                    }
                }
            }
            maybe_msg = ws_rx.next() => {
                match maybe_msg {
                    Some(Ok(Message::Text(txt))) => {
                        last_client_rx = tokio::time::Instant::now();
                        if let Ok(parsed) = serde_json::from_str::<ClientTermMsg>(&txt) {
                            match parsed {
                                ClientTermMsg::Input { data } => {
                                    match in_tx.try_send(data.into_bytes()) {
                                        Ok(()) => {}
                                        Err(mpsc::error::TrySendError::Closed(_)) => {
                                            reason = "pty_write_closed";
                                            break;
                                        }
                                        Err(mpsc::error::TrySendError::Full(_)) => {
                                            warn!("term input buffer full (session={session}), dropping chunk");
                                        }
                                    }
                                }
                                ClientTermMsg::Resize { cols, rows } => {
                                    let m = Arc::clone(&master);
                                    let c = cols.clamp(20, 300);
                                    let r = rows.clamp(8, 120);
                                    let _ = tokio::task::spawn_blocking(move || {
                                        if let Ok(guard) = m.lock() {
                                            let _ = guard.resize(PtySize {
                                                rows: r,
                                                cols: c,
                                                pixel_width: 0,
                                                pixel_height: 0,
                                            });
                                        }
                                    }).await;
                                }
                                ClientTermMsg::Ping => {
                                    if !matches!(
                                        tokio::time::timeout(
                                            Duration::from_secs(5),
                                            ws_tx.send(Message::Text(r#"{"type":"pong"}"#.into())),
                                        ).await,
                                        Ok(Ok(()))
                                    ) {
                                        reason = "ws_pong_failed";
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        last_client_rx = tokio::time::Instant::now();
                        match in_tx.try_send(bin.to_vec()) {
                            Ok(()) => {}
                            Err(mpsc::error::TrySendError::Closed(_)) => {
                                reason = "pty_write_closed";
                                break;
                            }
                            Err(mpsc::error::TrySendError::Full(_)) => {
                                warn!("term binary buffer full (session={session}), dropping chunk");
                            }
                        }
                    }
                    Some(Ok(Message::Pong(_))) | Some(Ok(Message::Ping(_))) => {
                        last_client_rx = tokio::time::Instant::now();
                    }
                    Some(Ok(Message::Close(_))) => {
                        reason = "ws_close";
                        break;
                    }
                    None => {
                        reason = "ws_eof";
                        break;
                    }
                    Some(Err(_)) => {
                        reason = "ws_read_err";
                        break;
                    }
                }
            }
        }
    }

    // Detach and reap tmux client off the async worker before closing the PTY writer channel.
    kill_and_reap(child).await;
    drop(in_tx);
    read_handle.abort();
    write_handle.abort();
    info!("term ws closed (session={session}, reason={reason})");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_session_name_accepts_clean_names() {
        assert_eq!(validate_session_name("vibe_1-dev").unwrap(), "vibe_1-dev");
    }

    #[test]
    fn validate_session_name_rejects_shell_injection_and_leading_dash() {
        assert!(validate_session_name("vibe;rm -rf /").is_err());
        assert!(validate_session_name("-Lfoo").is_err());
    }

    #[test]
    fn parse_tmux_sessions_prioritizes_agy_and_recency() {
        let raw = "\
vibe\t1\t0\t9999
agy-old\t1\t1\t100
dev\t2\t0\t500
agy-new\t1\t1\t2000
";
        let list = parse_tmux_sessions(raw);
        let names: Vec<&str> = list.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, vec!["agy-new", "agy-old", "vibe", "dev"]);
        assert!(list[0].attached);
        assert_eq!(list[0].last_activity, 2000);
    }

    #[test]
    fn client_term_msg_parses_ping() {
        let msg: ClientTermMsg = serde_json::from_str(r#"{"type":"ping"}"#).unwrap();
        assert_eq!(msg, ClientTermMsg::Ping);
    }
}
