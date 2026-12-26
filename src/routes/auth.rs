use axum::{
    Json,
    extract::State,
    http::{HeaderMap, HeaderValue, header},
    response::IntoResponse,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use sysinfo::System;

use crate::{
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

pub async fn me(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<MeResponse> {
    let hostname = System::host_name().unwrap_or_else(|| "arch-laptop".to_owned());
    Json(MeResponse {
        authenticated: is_authenticated(&state, &headers),
        hostname,
    })
}

pub async fn login(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<LoginPayload>,
) -> Result<impl IntoResponse, AppError> {
    {
        let mut rl = state.rate_limiter.lock().await;
        rl.check()?;
        if !verify_pin(&state.config.pin, payload.pin.trim()) {
            rl.record_failure();
            return Err(AppError::Unauthorized);
        }
        rl.reset();
    }

    let token = create_session_token(&state.config.hmac_secret)?;
    let cookie = format!(
        "{SESSION_COOKIE_NAME}={token}; HttpOnly; SameSite=Lax; Path=/; Max-Age={}",
        60 * 60 * 24 * 30
    );

    let mut headers = HeaderMap::new();
    let cookie_val =
        HeaderValue::from_str(&cookie).map_err(|e| AppError::Internal(e.to_string()))?;
    headers.insert(header::SET_COOKIE, cookie_val);

    Ok((headers, Json(serde_json::json!({ "ok": true }))))
}

pub async fn logout() -> Result<impl IntoResponse, AppError> {
    let cookie = format!("{SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
    let mut headers = HeaderMap::new();
    let cookie_val =
        HeaderValue::from_str(&cookie).map_err(|e| AppError::Internal(e.to_string()))?;
    headers.insert(header::SET_COOKIE, cookie_val);
    Ok((headers, Json(serde_json::json!({ "ok": true }))))
}
