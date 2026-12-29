use axum::{Json, extract::State};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

use crate::{config::Config, error::AppError, state::AppState};

const MAX_TG_ERR_BYTES: usize = 512;

#[derive(Debug, Serialize)]
pub struct NotifyConfigResponse {
    pub configured: bool,
    pub has_token: bool,
    pub chat_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateNotifyConfigPayload {
    pub bot_token: Option<String>,
    pub chat_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct SendNotifyPayload {
    pub message: String,
}

fn validate_bot_token(token: &str) -> Result<(), AppError> {
    let Some((digits, secret)) = token.split_once(':') else {
        return Err(AppError::BadRequest(
            "Format Telegram Bot Token tidak valid".to_owned(),
        ));
    };
    if digits.is_empty()
        || !digits.chars().all(|c| c.is_ascii_digit())
        || secret.is_empty()
        || secret.len() > 128
        || !secret
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(AppError::BadRequest(
            "Format Telegram Bot Token tidak valid".to_owned(),
        ));
    }
    Ok(())
}

pub async fn get_config(State(state): State<Arc<AppState>>) -> Json<NotifyConfigResponse> {
    let tg = state.telegram.read().await;
    let has_token = tg.bot_token.as_deref().is_some_and(|s| !s.trim().is_empty());
    let chat_id = tg.chat_id.clone().filter(|s| !s.trim().is_empty());
    let configured = has_token && chat_id.is_some();

    Json(NotifyConfigResponse {
        configured,
        has_token,
        chat_id,
    })
}

pub async fn update_config(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<UpdateNotifyConfigPayload>,
) -> Result<Json<NotifyConfigResponse>, AppError> {
    let validated_token = match payload.bot_token {
        Some(raw) => {
            let trimmed = raw.trim().to_owned();
            if trimmed.is_empty() {
                None
            } else {
                validate_bot_token(&trimmed)?;
                Some(trimmed)
            }
        }
        None => None,
    };
    let next_chat_opt = payload.chat_id.map(|raw| {
        let trimmed = raw.trim().to_owned();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    });

    // Serialize disk saves without holding `state.telegram` write lock across I/O,
    // and patch the fresh on-disk config so manual edits (e.g. PIN/bind_addr) are preserved.
    let _save_guard = state.notify_save_lock.lock().await;
    let cfg_path = state.config_path.clone();
    let tok_for_disk = validated_token.clone();
    let chat_for_disk = next_chat_opt.clone();

    let (saved_token, saved_chat) = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        let mut disk_cfg = Config::load_from(&cfg_path)?;
        if let Some(tok) = tok_for_disk {
            disk_cfg.telegram_bot_token = Some(tok);
        }
        if let Some(chat) = chat_for_disk {
            disk_cfg.telegram_chat_id = chat;
        }
        disk_cfg.save(&cfg_path)?;
        Ok((disk_cfg.telegram_bot_token, disk_cfg.telegram_chat_id))
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))??;

    {
        let mut tg = state.telegram.write().await;
        tg.bot_token = saved_token.clone();
        tg.chat_id = saved_chat.clone();
    }

    let has_token = saved_token
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    let chat_id = saved_chat.filter(|s| !s.trim().is_empty());
    let configured = has_token && chat_id.is_some();

    Ok(Json(NotifyConfigResponse {
        configured,
        has_token,
        chat_id,
    }))
}

pub async fn send_notification(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<SendNotifyPayload>,
) -> Result<Json<serde_json::Value>, AppError> {
    let msg = payload.message.trim();
    if msg.is_empty() {
        return Err(AppError::BadRequest("Pesan tidak boleh kosong".to_owned()));
    }

    let (token, chat_id) = {
        let tg = state.telegram.read().await;
        (tg.bot_token.clone(), tg.chat_id.clone())
    };

    let (Some(token), Some(chat_id)) = (token, chat_id) else {
        return Err(AppError::BadRequest(
            "Isi Telegram Bot Token & Chat ID dulu".to_owned(),
        ));
    };

    send_telegram_message(&state.http_client, &token, &chat_id, msg).await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

/// Shared Telegram Bot API sender used by both HTTP endpoint and `kuroko notify` CLI.
pub async fn send_telegram_message(
    client: &reqwest::Client,
    bot_token: &str,
    chat_id: &str,
    message: &str,
) -> Result<(), AppError> {
    validate_bot_token(bot_token)?;
    let url = format!("https://api.telegram.org/bot{bot_token}/sendMessage");
    let body = serde_json::to_vec(&serde_json::json!({
        "chat_id": chat_id,
        "text": message,
    }))
    .map_err(|e| AppError::Internal(e.to_string()))?;

    let resp = client
        .post(&url)
        .header("Content-Type", "application/json")
        .body(body)
        .send()
        .await
        .map_err(|e| AppError::Internal(format!("Gagal kirim ke Telegram: {}", e.without_url())))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let mut raw = resp.bytes().await.unwrap_or_default().to_vec();
        raw.truncate(MAX_TG_ERR_BYTES);
        let err_text = String::from_utf8_lossy(&raw);
        return Err(AppError::BadRequest(format!(
            "Telegram error ({status}): {err_text}"
        )));
    }

    Ok(())
}
