use axum::{
    Json,
    body::Body,
    extract::{Path, Request, State},
    http::{HeaderName, HeaderValue, StatusCode},
    response::Response,
};
use serde::Serialize;
use std::{collections::BTreeMap, net::SocketAddr, sync::Arc};
use tokio::{
    io::copy_bidirectional,
    net::{TcpListener, TcpStream},
    process::Command,
};
use tracing::{info, warn};

use crate::{
    env_detect::query_tailscale,
    error::AppError,
    state::{AppState, PortBridge},
};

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
    let out = Command::new("ss").args(["-tlnpH"]).output().await?;
    let stdout = String::from_utf8_lossy(&out.stdout);

    let bridges = state.port_bridges.lock().await;
    let active_bridge_ports: std::collections::HashSet<u16> =
        bridges.values().map(|b| b.bridge_port).collect();

    let mut by_port: BTreeMap<u16, PortEntry> = BTreeMap::new();
    for line in stdout.lines() {
        let Some((addr, port, process)) = parse_ss_line(line) else {
            continue;
        };
        // Skip internal Kuroko ports and our own bridge ports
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
    if target_port == state.config.port || target_port == state.config.vnc_port || target_port == 22
    {
        return Err(AppError::Forbidden(
            "Cannot bridge protected system port".to_owned(),
        ));
    }

    let ts = query_tailscale().await;
    let bind_ip = ts.ip.unwrap_or_else(|| "127.0.0.1".to_owned());

    {
        let bridges = state.port_bridges.lock().await;
        if let Some(existing) = bridges.get(&target_port) {
            return Ok(Json(BridgeResponse {
                target_port,
                bridge_port: existing.bridge_port,
                bind_ip,
            }));
        }
    }

    // Prefer port + 10000 if in valid range, otherwise pick an ephemeral OS port on tailscale IP
    let preferred = target_port.checked_add(10_000).unwrap_or(0);
    let listener = match TcpListener::bind(format!("{bind_ip}:{preferred}")).await {
        Ok(l) => l,
        Err(_) => TcpListener::bind(format!("{bind_ip}:0")).await?,
    };
    let actual_addr: SocketAddr = listener.local_addr()?;
    let bridge_port = actual_addr.port();

    let cancel = state.shutdown.child_token();
    let task_cancel = cancel.clone();

    tokio::spawn(async move {
        info!("Tailscale TCP bridge active: {bind_ip}:{bridge_port} -> 127.0.0.1:{target_port}");
        loop {
            tokio::select! {
                _ = task_cancel.cancelled() => break,
                accept_res = listener.accept() => {
                    let Ok((mut inbound, _)) = accept_res else {
                        break;
                    };
                    tokio::spawn(async move {
                        match TcpStream::connect(("127.0.0.1", target_port)).await {
                            Ok(mut outbound) => {
                                let _ = copy_bidirectional(&mut inbound, &mut outbound).await;
                            }
                            Err(e) => warn!("bridge upstream 127.0.0.1:{target_port} failed: {e}"),
                        }
                    });
                }
            }
        }
        info!("Tailscale TCP bridge stopped for :{target_port}");
    });

    state.port_bridges.lock().await.insert(
        target_port,
        PortBridge {
            bridge_port,
            cancel,
        },
    );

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
    proxy_local_http(state, port, "", req).await
}

pub async fn preview_path(
    state: State<Arc<AppState>>,
    Path((port, rest)): Path<(u16, String)>,
    req: Request,
) -> Result<Response, AppError> {
    proxy_local_http(state, port, &rest, req).await
}

async fn proxy_local_http(
    State(state): State<Arc<AppState>>,
    port: u16,
    rest: &str,
    req: Request,
) -> Result<Response, AppError> {
    if port == state.config.port || port == state.config.vnc_port || port == 22 {
        return Err(AppError::Forbidden(
            "Cannot proxy protected system port".to_owned(),
        ));
    }

    let query = req
        .uri()
        .query()
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let target_url = format!("http://127.0.0.1:{port}/{rest}{query}");
    let method = req.method().clone();
    let headers = req.headers().clone();

    let body_bytes = axum::body::to_bytes(req.into_body(), 10 * 1024 * 1024)
        .await
        .map_err(|e| AppError::BadRequest(e.to_string()))?;

    let mut outbound = state.http_client.request(method, &target_url);
    for (k, v) in &headers {
        let name = k.as_str();
        if matches!(
            name,
            "host" | "cookie" | "authorization" | "content-length" | "connection"
        ) {
            continue;
        }
        outbound = outbound.header(k, v);
    }
    if !body_bytes.is_empty() {
        outbound = outbound.body(body_bytes);
    }

    let upstream = outbound
        .send()
        .await
        .map_err(|e| AppError::BadRequest(format!("Upstream :{port} unreachable: {e}")))?;

    let status = StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let resp_headers = upstream.headers().clone();
    let resp_bytes = upstream
        .bytes()
        .await
        .map_err(|e| AppError::Internal(e.to_string()))?;

    let mut builder = Response::builder().status(status);
    for (k, v) in &resp_headers {
        let name = k.as_str();
        if matches!(name, "transfer-encoding" | "connection" | "content-length") {
            continue;
        }
        if let (Ok(hk), Ok(hv)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_bytes(v.as_bytes()),
        ) {
            builder = builder.header(hk, hv);
        }
    }

    builder
        .body(Body::from(resp_bytes))
        .map_err(|e| AppError::Internal(e.to_string()))
}
