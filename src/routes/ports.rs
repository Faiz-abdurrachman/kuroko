use axum::{
    Json,
    body::Body,
    extract::{Path, Request, State},
    http::{HeaderName, HeaderValue, StatusCode},
    response::Response,
};
use serde::Serialize;
use std::{
    collections::{BTreeMap, hash_map::Entry},
    net::SocketAddr,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::copy_bidirectional,
    net::{TcpListener, TcpStream},
    process::Command,
    sync::Semaphore,
};
use tracing::{info, warn};

use crate::{
    env_detect::query_tailscale,
    error::AppError,
    state::{AppState, PortBridge},
};

const MAX_BRIDGES: usize = 16;
const MAX_BRIDGE_CONNS: usize = 64;
const BRIDGE_IDLE_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_PREVIEW_REQ_BYTES: usize = 10 * 1024 * 1024;
const MAX_PREVIEW_RESP_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Serialize)]
pub struct PortEntry {
    pub port: u16,
    pub process: String,
    pub address: String,
    pub bridge_port: Option<u16>,
}

#[derive(Debug, Serialize)]
pub struct PortsResponse {
    pub tailscale_ip: Option<String>,
    pub ports: Vec<PortEntry>,
}

#[derive(Debug, Serialize)]
pub struct BridgeResponse {
    pub target_port: u16,
    pub bridge_port: u16,
    pub bind_ip: String,
}

fn parse_ss_line(line: &str) -> Option<(String, u16, String)> {
    let parts: Vec<&str> = line.split_whitespace().collect();
    if parts.len() < 5 || parts[0] != "LISTEN" {
        return None;
    }
    let local = parts[3];
    let (addr, port_str) = local.rsplit_once(':')?;
    let port = port_str.parse::<u16>().ok()?;
    let proc_col = parts.get(5).copied().unwrap_or("");
    let process = proc_col
        .split('"')
        .nth(1)
        .unwrap_or("service")
        .to_owned();
    Some((addr.to_owned(), port, process))
}

pub async fn list_ports(State(state): State<Arc<AppState>>) -> Result<Json<PortsResponse>, AppError> {
    let ts = query_tailscale().await;
    let out = tokio::time::timeout(
        Duration::from_secs(4),
        Command::new("ss").args(["-tlnpH"]).output(),
    )
    .await
    .map_err(|_| AppError::Internal("ss command timed out".to_owned()))??;
    if !out.status.success() {
        return Err(AppError::Internal("ss command failed".to_owned()));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);

    let bridges = state.port_bridges.lock().await;
    let active_bridge_ports: std::collections::HashSet<u16> =
        bridges.values().map(|b| b.bridge_port).collect();

    let mut by_port: BTreeMap<u16, PortEntry> = BTreeMap::new();
    for line in stdout.lines() {
        let Some((addr, port, process)) = parse_ss_line(line) else {
            continue;
        };
        if port == state.config.port
            || port == state.config.vnc_port
            || port == 22
            || active_bridge_ports.contains(&port)
        {
            continue;
        }
        let bridge_port = bridges.get(&port).map(|b| b.bridge_port);
        by_port.entry(port).or_insert(PortEntry {
            port,
            process,
            address: addr,
            bridge_port,
        });
    }

    Ok(Json(PortsResponse {
        tailscale_ip: ts.ip,
        ports: by_port.into_values().collect(),
    }))
}

pub async fn start_bridge(
    State(state): State<Arc<AppState>>,
    Path(target_port): Path<u16>,
) -> Result<Json<BridgeResponse>, AppError> {
    if target_port == 0
        || target_port == state.config.port
        || target_port == state.config.vnc_port
        || target_port == 22
    {
        return Err(AppError::Forbidden(
            "Cannot bridge protected system port".to_owned(),
        ));
    }

    let ts = query_tailscale().await;
    let bind_ip = if ts.online {
        ts.ip.unwrap_or_else(|| "127.0.0.1".to_owned())
    } else {
        "127.0.0.1".to_owned()
    };

    {
        let bridges = state.port_bridges.lock().await;
        if let Some(existing) = bridges.get(&target_port) {
            return Ok(Json(BridgeResponse {
                target_port,
                bridge_port: existing.bridge_port,
                bind_ip,
            }));
        }
        if bridges.values().any(|b| b.bridge_port == target_port) {
            return Err(AppError::Forbidden(
                "Cannot bridge an active bridge port".to_owned(),
            ));
        }
        if bridges.len() >= MAX_BRIDGES {
            return Err(AppError::BadRequest(
                "Too many active port bridges".to_owned(),
            ));
        }
    }

    let preferred = target_port.checked_add(10_000).unwrap_or(0);
    let listener = match TcpListener::bind(format!("{bind_ip}:{preferred}")).await {
        Ok(l) => l,
        Err(_) => TcpListener::bind(format!("{bind_ip}:0")).await?,
    };
    let actual_addr: SocketAddr = listener.local_addr()?;
    let bridge_port = actual_addr.port();

    let cancel = state.shutdown.child_token();
    {
        let mut bridges = state.port_bridges.lock().await;
        match bridges.entry(target_port) {
            Entry::Occupied(existing) => {
                // Another concurrent request won the race; drop our extra listener immediately.
                drop(listener);
                return Ok(Json(BridgeResponse {
                    target_port,
                    bridge_port: existing.get().bridge_port,
                    bind_ip,
                }));
            }
            Entry::Vacant(slot) => {
                slot.insert(PortBridge {
                    bridge_port,
                    cancel: cancel.clone(),
                });
            }
        }
    }

    let task_cancel = cancel.clone();
    let conn_sem = Arc::new(Semaphore::new(MAX_BRIDGE_CONNS));

    tokio::spawn(async move {
        info!("Tailscale TCP bridge active: {bind_ip}:{bridge_port} -> 127.0.0.1:{target_port}");
        loop {
            tokio::select! {
                _ = task_cancel.cancelled() => break,
                accept_res = listener.accept() => {
                    let Ok((mut inbound, _)) = accept_res else {
                        break;
                    };
                    let Ok(permit) = conn_sem.clone().try_acquire_owned() else {
                        drop(inbound);
                        continue;
                    };
                    tokio::spawn(async move {
                        let _permit = permit;
                        match tokio::time::timeout(
                            Duration::from_secs(5),
                            TcpStream::connect(("127.0.0.1", target_port)),
                        ).await {
                            Ok(Ok(mut outbound)) => {
                                let _ = tokio::time::timeout(
                                    BRIDGE_IDLE_TIMEOUT,
                                    copy_bidirectional(&mut inbound, &mut outbound),
                                ).await;
                            }
                            Ok(Err(e)) => warn!("bridge upstream 127.0.0.1:{target_port} failed: {e}"),
                            Err(_) => warn!("bridge upstream 127.0.0.1:{target_port} connect timed out"),
                        }
                    });
                }
            }
        }
        info!("Tailscale TCP bridge stopped for :{target_port}");
    });

    Ok(Json(BridgeResponse {
        target_port,
        bridge_port,
        bind_ip: actual_addr.ip().to_string(),
    }))
}

pub async fn stop_bridge(
    State(state): State<Arc<AppState>>,
    Path(target_port): Path<u16>,
) -> Json<serde_json::Value> {
    if let Some(bridge) = state.port_bridges.lock().await.remove(&target_port) {
        bridge.cancel.cancel();
    }
    Json(serde_json::json!({ "ok": true }))
}

pub async fn preview_root(
    state: State<Arc<AppState>>,
    Path(port): Path<u16>,
    req: Request,
) -> Result<Response, AppError> {
    proxy_local_http(state, port, req).await
}

pub async fn preview_path(
    state: State<Arc<AppState>>,
    Path((port, _rest)): Path<(u16, String)>,
    req: Request,
) -> Result<Response, AppError> {
    proxy_local_http(state, port, req).await
}

fn raw_preview_suffix(uri_path: &str, port: u16) -> &str {
    let prefix = format!("/preview/{port}");
    uri_path
        .strip_prefix(&prefix)
        .unwrap_or("")
        .trim_start_matches('/')
}

async fn proxy_local_http(
    State(state): State<Arc<AppState>>,
    port: u16,
    req: Request,
) -> Result<Response, AppError> {
    if port == 0 || port == state.config.port || port == state.config.vnc_port || port == 22 {
        return Err(AppError::Forbidden(
            "Cannot proxy protected system port".to_owned(),
        ));
    }

    let suffix = raw_preview_suffix(req.uri().path(), port);
    let query = req
        .uri()
        .query()
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let target_url = format!("http://127.0.0.1:{port}/{suffix}{query}");
    let method = req.method().clone();
    let headers = req.headers().clone();

    let body_bytes = axum::body::to_bytes(req.into_body(), MAX_PREVIEW_REQ_BYTES)
        .await
        .map_err(|e| AppError::BadRequest(e.to_string()))?;

    let mut connection_tokens: Vec<String> = Vec::new();
    for val in headers.get_all("connection") {
        if let Ok(s) = val.to_str() {
            connection_tokens.extend(s.split(',').map(|p| p.trim().to_ascii_lowercase()));
        }
    }

    let mut outbound = state.http_client.request(method, &target_url);
    for (k, v) in &headers {
        let name = k.as_str();
        if matches!(
            name,
            "host"
                | "cookie"
                | "authorization"
                | "proxy-authorization"
                | "content-length"
                | "connection"
                | "upgrade"
                | "referer"
                | "origin"
        ) || connection_tokens.iter().any(|t| t == name)
        {
            continue;
        }
        outbound = outbound.header(k, v);
    }
    if !body_bytes.is_empty() {
        outbound = outbound.body(body_bytes);
    }

    let mut upstream = outbound
        .send()
        .await
        .map_err(|e| AppError::BadRequest(format!("Upstream :{port} unreachable: {}", e.without_url())))?;

    let status = StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let resp_headers = upstream.headers().clone();
    if let Some(cl) = upstream.content_length()
        && cl > MAX_PREVIEW_RESP_BYTES as u64
    {
        return Err(AppError::BadRequest(
            "Upstream preview response too large".to_owned(),
        ));
    }

    let mut resp_bytes = Vec::new();
    while let Some(chunk) = upstream
        .chunk()
        .await
        .map_err(|e| AppError::Internal(e.without_url().to_string()))?
    {
        if resp_bytes.len().saturating_add(chunk.len()) > MAX_PREVIEW_RESP_BYTES {
            return Err(AppError::BadRequest(
                "Upstream preview response too large".to_owned(),
            ));
        }
        resp_bytes.extend_from_slice(&chunk);
    }

    let mut builder = Response::builder().status(status);
    for (k, v) in &resp_headers {
        let name = k.as_str();
        if matches!(
            name,
            "transfer-encoding"
                | "connection"
                | "content-length"
                | "set-cookie"
                | "service-worker-allowed"
                | "clear-site-data"
                | "content-security-policy"
                | "content-security-policy-report-only"
        ) || name.starts_with("access-control-allow-")
        {
            continue;
        }
        if let (Ok(hk), Ok(hv)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_bytes(v.as_bytes()),
        ) {
            builder = builder.header(hk, hv);
        }
    }
    // Isolate previewed local apps from Kuroko's origin cookies & /ws/term API.
    builder = builder.header(
        "content-security-policy",
        "sandbox allow-scripts allow-forms",
    );

    builder
        .body(Body::from(resp_bytes))
        .map_err(|e| AppError::Internal(e.to_string()))
}
