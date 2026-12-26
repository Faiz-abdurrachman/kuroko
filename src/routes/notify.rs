use axum::{Json, extract::State};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

use crate::{error::AppError, state::AppState};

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
    let mut tg = state.telegram.write().await;

    if let Some(raw_token) = payload.bot_token {
        let trimmed = raw_token.trim().to_owned();
        if !trimmed.is_empty() {
            tg.bot_token = Some(trimmed);
        }
    }
    if let Some(raw_chat) = payload.chat_id {
        let trimmed = raw_chat.trim().to_owned();
        tg.chat_id = if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        };
    }

    let mut next_cfg = state.config.clone();
    next_cfg.telegram_bot_token = tg.bot_token.clone();
    next_cfg.telegram_chat_id = tg.chat_id.clone();

    let cfg_path = state.config_path.clone();
    tokio::task::spawn_blocking(move || next_cfg.save(&cfg_path))
        .await
        .map_err(|e| AppError::Internal(e.to_string()))??;

    let has_token = tg.bot_token.as_deref().is_some_and(|s| !s.trim().is_empty());
    let chat_id = tg.chat_id.clone().filter(|s| !s.trim().is_empty());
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
        .map_err(|e| AppError::Internal(format!("Gagal kirim ke Telegram: {e}")))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(AppError::BadRequest(format!(
            "Telegram error ({status}): {body}"
        )));
    }

    Ok(())
}
