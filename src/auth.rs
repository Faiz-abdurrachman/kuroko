use axum::{
    extract::{Request, State},
    http::{HeaderMap, Method, header},
    middleware::Next,
    response::Response,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use hmac::{Hmac, Mac};
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    net::IpAddr,
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use tokio::sync::Mutex;
use tracing::warn;

use crate::{error::AppError, state::AppState};

type HmacSha256 = Hmac<Sha256>;

pub const SESSION_COOKIE_NAME: &str = "kuroko_session";
const SESSION_TTL_SECS: u64 = 60 * 60 * 24 * 30; // 30 days
const MAX_FAILED_ATTEMPTS: u32 = 5;
const BASE_LOCKOUT_SECS: u64 = 60;
const MAX_LOCKOUT_SECS: u64 = 900;
const MAX_BUCKETS: usize = 256;

#[derive(Debug, Default)]
struct AttemptBucket {
    failed_attempts: u32,
    lockout_tier: u32,
    locked_until: Option<Instant>,
    last_seen: Option<Instant>,
}

#[derive(Debug, Default)]
pub struct RateLimiter {
    buckets: HashMap<IpAddr, AttemptBucket>,
}

impl RateLimiter {
    pub fn check(&mut self, ip: IpAddr) -> Result<(), AppError> {
        let now = Instant::now();
        if let Some(bucket) = self.buckets.get_mut(&ip)
            && let Some(until) = bucket.locked_until
        {
            if now < until {
                let remaining = until.duration_since(now).as_secs().max(1);
                return Err(AppError::RateLimited(remaining));
            }
            bucket.locked_until = None;
            bucket.failed_attempts = 0;
        }
        Ok(())
    }

    pub fn record_failure(&mut self, ip: IpAddr) {
        let now = Instant::now();
        if self.buckets.len() >= MAX_BUCKETS && !self.buckets.contains_key(&ip) {
            self.buckets
                .retain(|_, b| b.locked_until.is_some_and(|u| u > now));
            if self.buckets.len() >= MAX_BUCKETS
                && let Some(oldest_ip) = self
                    .buckets
                    .iter()
                    .min_by_key(|(_, b)| b.last_seen)
                    .map(|(k, _)| *k)
            {
                self.buckets.remove(&oldest_ip);
            }
        }
        let bucket = self.buckets.entry(ip).or_default();
        bucket.last_seen = Some(now);
        bucket.failed_attempts = bucket.failed_attempts.saturating_add(1);
        if bucket.failed_attempts >= MAX_FAILED_ATTEMPTS {
            let mult = 1u64 << bucket.lockout_tier.min(4);
            let secs = (BASE_LOCKOUT_SECS * mult).min(MAX_LOCKOUT_SECS);
            bucket.locked_until = Some(now + Duration::from_secs(secs));
            bucket.lockout_tier = bucket.lockout_tier.saturating_add(1);
            warn!("Rate-limiting login attempts from {ip} for {secs}s");
        }
    }

    pub fn reset(&mut self, ip: IpAddr) {
        self.buckets.remove(&ip);
    }
}

pub fn verify_pin(expected: &str, supplied: &str) -> bool {
    let a = Sha256::digest(expected.as_bytes());
    let b = Sha256::digest(supplied.as_bytes());
    a.ct_eq(&b).into()
}

pub fn create_session_token(secret: &str, epoch: u64) -> Result<String, AppError> {
    let exp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| AppError::Internal(e.to_string()))?
        .as_secs()
        + SESSION_TTL_SECS;

    let mut nonce = [0u8; 16];
    rand::rng().fill_bytes(&mut nonce);
    let jti = URL_SAFE_NO_PAD.encode(nonce);
    let payload = format!("v2.{epoch}.{exp}.{jti}");
    let sig = sign(secret, &payload)?;
    Ok(format!("{payload}.{sig}"))
}

pub fn verify_session_token(secret: &str, expected_epoch: u64, token: &str) -> bool {
    let mut parts = token.split('.');
    let Some(ver) = parts.next() else { return false };
    let Some(epoch_str) = parts.next() else { return false };
    let Some(exp_str) = parts.next() else { return false };
    let Some(jti) = parts.next() else { return false };
    let Some(sig) = parts.next() else { return false };
    if parts.next().is_some() || ver != "v2" || jti.is_empty() {
        return false;
    }

    let Ok(epoch) = epoch_str.parse::<u64>() else {
        return false;
    };
    if epoch != expected_epoch {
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

    let payload = format!("{ver}.{epoch_str}.{exp_str}.{jti}");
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

enum AuthKind {
    Cookie,
    Bearer,
}

fn auth_kind(state: &AppState, headers: &HeaderMap) -> Option<AuthKind> {
    let epoch = state.session_epoch.load(Ordering::Acquire);
    if let Some(cookie) = extract_session_cookie(headers)
        && verify_session_token(&state.config.hmac_secret, epoch, &cookie)
    {
        return Some(AuthKind::Cookie);
    }

    // Bearer accepts ONLY signed HMAC session tokens (never the raw 6-digit PIN),
    // closing the rate-limit bypass on protected routes.
    if let Some(auth) = headers.get(header::AUTHORIZATION)
        && let Ok(raw) = auth.to_str()
        && let Some(token) = raw.strip_prefix("Bearer ")
        && verify_session_token(&state.config.hmac_secret, epoch, token)
    {
        return Some(AuthKind::Bearer);
    }

    None
}

pub fn is_authenticated(state: &AppState, headers: &HeaderMap) -> bool {
    auth_kind(state, headers).is_some()
}

pub fn is_same_origin(headers: &HeaderMap, require_origin_for_ws: bool) -> bool {
    if let Some(sfs) = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok())
        && sfs.eq_ignore_ascii_case("cross-site")
    {
        return false;
    }

    let Some(host) = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(header::HOST))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return true;
    };

    let Some(origin) = headers
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
    else {
        return !require_origin_for_ws;
    };

    let Some(origin_host) = origin
        .strip_prefix("https://")
        .or_else(|| origin.strip_prefix("http://"))
        .map(|s| s.split('/').next().unwrap_or(s))
    else {
        return false;
    };

    origin_host.eq_ignore_ascii_case(host)
}

pub async fn require_auth(
    State(state): State<Arc<AppState>>,
    req: Request,
    next: Next,
) -> Result<Response, AppError> {
    let kind = auth_kind(&state, req.headers()).ok_or(AppError::Unauthorized)?;

    if matches!(kind, AuthKind::Cookie) {
        let is_ws = req
            .headers()
            .get(header::UPGRADE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|u| u.eq_ignore_ascii_case("websocket"));
        let is_mutation = !matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS);
        if (is_ws || is_mutation) && !is_same_origin(req.headers(), is_ws) {
            return Err(AppError::Forbidden("Cross-origin request blocked".to_owned()));
        }
    }

    Ok(next.run(req).await)
}

pub type SharedRateLimiter = Mutex<RateLimiter>;

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    #[test]
    fn session_token_roundtrip_and_revocation() {
        let secret = "super-secret-key-for-test";
        let token = create_session_token(secret, 1).unwrap();
        assert!(verify_session_token(secret, 1, &token));
        assert!(!verify_session_token(secret, 2, &token));
    }

    #[test]
    fn session_token_rejects_tampering() {
        let secret = "super-secret-key-for-test";
        let token = create_session_token(secret, 1).unwrap();
        let tampered = format!("{token}x");
        assert!(!verify_session_token(secret, 1, &tampered));
    }

    #[test]
    fn rate_limiter_locks_per_ip_with_backoff() {
        let mut rl = RateLimiter::default();
        let ip1 = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1));
        let ip2 = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 2));
        for _ in 0..5 {
            rl.record_failure(ip1);
        }
        assert!(matches!(rl.check(ip1), Err(AppError::RateLimited(_))));
        assert!(rl.check(ip2).is_ok());
    }

    #[test]
    fn same_origin_blocks_cross_port_and_cross_site() {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, "127.0.0.1:8787".parse().unwrap());
        h.insert(header::ORIGIN, "http://127.0.0.1:3000".parse().unwrap());
        assert!(!is_same_origin(&h, true));

        h.insert(header::ORIGIN, "http://127.0.0.1:8787".parse().unwrap());
        assert!(is_same_origin(&h, true));

        h.insert("sec-fetch-site", "cross-site".parse().unwrap());
        assert!(!is_same_origin(&h, true));
    }
}
