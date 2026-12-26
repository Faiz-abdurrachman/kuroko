use axum::{
    extract::{Request, State},
    http::{HeaderMap, header},
    middleware::Next,
    response::Response,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::{
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use tokio::sync::Mutex;

use crate::{error::AppError, state::AppState};

type HmacSha256 = Hmac<Sha256>;

pub const SESSION_COOKIE_NAME: &str = "kuroko_session";
const SESSION_TTL_SECS: u64 = 60 * 60 * 24 * 30; // 30 days
const MAX_FAILED_ATTEMPTS: u32 = 5;
const LOCKOUT_SECS: u64 = 60;

#[derive(Debug, Default)]
pub struct RateLimiter {
    failed_attempts: u32,
    locked_until: Option<Instant>,
}

impl RateLimiter {
    pub fn check(&mut self) -> Result<(), AppError> {
        if let Some(until) = self.locked_until {
            let now = Instant::now();
            if now < until {
                let remaining = until.duration_since(now).as_secs().max(1);
                return Err(AppError::RateLimited(remaining));
            }
            self.locked_until = None;
            self.failed_attempts = 0;
        }
        Ok(())
    }

    pub fn record_failure(&mut self) {
        self.failed_attempts = self.failed_attempts.saturating_add(1);
        if self.failed_attempts >= MAX_FAILED_ATTEMPTS {
            self.locked_until = Some(Instant::now() + Duration::from_secs(LOCKOUT_SECS));
        }
    }

    pub fn reset(&mut self) {
        self.failed_attempts = 0;
        self.locked_until = None;
    }
}

pub fn verify_pin(expected: &str, supplied: &str) -> bool {
    expected.as_bytes().ct_eq(supplied.as_bytes()).into()
}

pub fn create_session_token(secret: &str) -> Result<String, AppError> {
    let exp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| AppError::Internal(e.to_string()))?
        .as_secs()
        + SESSION_TTL_SECS;

    let payload = format!("v1.{exp}");
    let sig = sign(secret, &payload)?;
    Ok(format!("{payload}.{sig}"))
}

pub fn verify_session_token(secret: &str, token: &str) -> bool {
    let mut parts = token.split('.');
    let Some(ver) = parts.next() else { return false };
    let Some(exp_str) = parts.next() else { return false };
    let Some(sig) = parts.next() else { return false };
    if parts.next().is_some() || ver != "v1" {
        return false;
    }

    let Ok(exp) = exp_str.parse::<u64>() else {
        return false;
    };
    let Ok(now) = SystemTime::now().duration_since(UNIX_EPOCH) else {
        return false;
    };
    if now.as_secs() > exp {
        return false;
    }

    let payload = format!("{ver}.{exp_str}");
    let Ok(expected_sig) = sign(secret, &payload) else {
        return false;
    };

    expected_sig.as_bytes().ct_eq(sig.as_bytes()).into()
}

fn sign(secret: &str, payload: &str) -> Result<String, AppError> {
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes())
        .map_err(|e| AppError::Internal(e.to_string()))?;
    mac.update(payload.as_bytes());
    let bytes = mac.finalize().into_bytes();
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

pub fn extract_session_cookie(headers: &HeaderMap) -> Option<String> {
    for val in headers.get_all(header::COOKIE) {
        let Ok(raw) = val.to_str() else { continue };
        for part in raw.split(';') {
            let trimmed = part.trim();
            if let Some(v) = trimmed.strip_prefix(&format!("{SESSION_COOKIE_NAME}=")) {
                return Some(v.to_owned());
            }
        }
    }
    None
}

pub fn is_authenticated(state: &AppState, headers: &HeaderMap) -> bool {
    if let Some(cookie) = extract_session_cookie(headers)
        && verify_session_token(&state.config.hmac_secret, &cookie)
    {
        return true;
    }

    if let Some(auth) = headers.get(header::AUTHORIZATION)
        && let Ok(raw) = auth.to_str()
        && let Some(token) = raw.strip_prefix("Bearer ")
        && (verify_pin(&state.config.pin, token)
            || verify_session_token(&state.config.hmac_secret, token))
    {
        return true;
    }

    false
}

pub async fn require_auth(
    State(state): State<Arc<AppState>>,
    req: Request,
    next: Next,
) -> Result<Response, AppError> {
    if !is_authenticated(&state, req.headers()) {
        return Err(AppError::Unauthorized);
    }
    Ok(next.run(req).await)
}

pub type SharedRateLimiter = Mutex<RateLimiter>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_token_roundtrip_succeeds() {
        let secret = "super-secret-key-for-test";
        let token = create_session_token(secret).unwrap();
        assert!(verify_session_token(secret, &token));
    }

    #[test]
    fn session_token_rejects_tampering() {
        let secret = "super-secret-key-for-test";
        let token = create_session_token(secret).unwrap();
        let tampered = format!("{token}x");
        assert!(!verify_session_token(secret, &tampered));
    }

    #[test]
    fn rate_limiter_locks_after_five_failures() {
        let mut rl = RateLimiter::default();
        for _ in 0..5 {
            rl.record_failure();
        }
        assert!(matches!(rl.check(), Err(AppError::RateLimited(_))));
    }
}
