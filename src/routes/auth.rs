use axum::{
    Json,
    extract::{ConnectInfo, State},
    http::{HeaderMap, HeaderValue, header},
    response::IntoResponse,
};
use serde::{Deserialize, Serialize};
use std::{
    net::{IpAddr, SocketAddr},
    sync::{Arc, atomic::Ordering},
};
use sysinfo::System;

use crate::{
    ClientAddr,
    auth::{SESSION_COOKIE_NAME, create_session_token, is_authenticated, verify_pin},
    error::AppError,
    state::AppState,
};

#[derive(Debug, Deserialize)]
pub struct LoginPayload {
    pub pin: String,
}

#[derive(Debug, Serialize)]
pub struct MeResponse {
    pub authenticated: bool,
    pub hostname: String,
}

fn client_ip(peer: SocketAddr, headers: &HeaderMap) -> IpAddr {
    if peer.ip().is_loopback()
        && let Some(xff) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok())
        && let Some(first) = xff.split(',').next().map(str::trim)
        && let Ok(ip) = first.parse::<IpAddr>()
    {
        return ip;
    }
    peer.ip()
}

fn is_https(peer: SocketAddr, headers: &HeaderMap) -> bool {
    if peer.ip().is_loopback()
        && let Some(proto) = headers
            .get("x-forwarded-proto")
            .and_then(|v| v.to_str().ok())
    {
        return proto.eq_ignore_ascii_case("https");
    }
    false
}

pub async fn me(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<MeResponse> {
    let authenticated = is_authenticated(&state, &headers);
    let hostname = if authenticated {
        System::host_name().unwrap_or_else(|| "arch-laptop".to_owned())
    } else {
        "Kuroko".to_owned()
    };
    Json(MeResponse {
        authenticated,
        hostname,
    })
}

pub async fn login(
    State(state): State<Arc<AppState>>,
    ConnectInfo(ClientAddr(peer)): ConnectInfo<ClientAddr>,
    headers: HeaderMap,
    Json(payload): Json<LoginPayload>,
) -> Result<impl IntoResponse, AppError> {
    let ip = client_ip(peer, &headers);
    {
        let mut rl = state.rate_limiter.lock().await;
        rl.check(ip)?;
        if !verify_pin(&state.config.pin, payload.pin.trim()) {
            rl.record_failure(ip);
            return Err(AppError::Unauthorized);
        }
        rl.reset(ip);
    }

    let epoch = state.session_epoch.load(Ordering::Acquire);
    let token = create_session_token(&state.config.hmac_secret, epoch)?;
    let secure = if is_https(peer, &headers) {
        "; Secure"
    } else {
        ""
    };
    let cookie = format!(
        "{SESSION_COOKIE_NAME}={token}; HttpOnly; SameSite=Lax; Path=/; Max-Age={}{secure}",
        60 * 60 * 24 * 30
    );

    let mut resp_headers = HeaderMap::new();
    let cookie_val =
        HeaderValue::from_str(&cookie).map_err(|e| AppError::Internal(e.to_string()))?;
    resp_headers.insert(header::SET_COOKIE, cookie_val);

    Ok((resp_headers, Json(serde_json::json!({ "ok": true }))))
}

pub async fn logout(
    State(state): State<Arc<AppState>>,
    ConnectInfo(ClientAddr(peer)): ConnectInfo<ClientAddr>,
    headers: HeaderMap,
) -> Result<impl IntoResponse, AppError> {
    // Only authenticated callers may bump session_epoch to avoid unauthenticated logout DoS.
    if is_authenticated(&state, &headers) {
        state.session_epoch.fetch_add(1, Ordering::AcqRel);
    }
    let secure = if is_https(peer, &headers) {
        "; Secure"
    } else {
        ""
    };
    let cookie = format!("{SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0{secure}");
    let mut resp_headers = HeaderMap::new();
    let cookie_val =
        HeaderValue::from_str(&cookie).map_err(|e| AppError::Internal(e.to_string()))?;
    resp_headers.insert(header::SET_COOKIE, cookie_val);
    Ok((resp_headers, Json(serde_json::json!({ "ok": true }))))
}
