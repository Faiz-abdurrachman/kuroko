pub mod audio;
pub mod auth;
pub mod files;
pub mod hypr;
pub mod mic;
pub mod notify;
pub mod ports;
pub mod remote;
pub mod system;
pub mod terminal;
pub mod vnc;

use axum::{
    Router,
    extract::Request,
    http::{HeaderValue, StatusCode, Uri, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{any, delete, get, post},
};
use rust_embed::Embed;
use std::sync::Arc;
use tower_http::compression::CompressionLayer;

use crate::{auth::require_auth, state::AppState};

#[derive(Embed)]
#[folder = "web/dist"]
struct WebAssets;

async fn security_headers(req: Request, next: Next) -> Response {
    let is_preview = req.uri().path().starts_with("/preview/");
    let mut resp = next.run(req).await;
    let headers = resp.headers_mut();
    headers
        .entry(header::X_CONTENT_TYPE_OPTIONS)
        .or_insert_with(|| HeaderValue::from_static("nosniff"));
    headers
        .entry(header::REFERRER_POLICY)
        .or_insert_with(|| HeaderValue::from_static("no-referrer"));
    if !is_preview {
        headers
            .entry(header::X_FRAME_OPTIONS)
            .or_insert_with(|| HeaderValue::from_static("DENY"));
    }
    resp
}

pub fn build_router(state: Arc<AppState>) -> Router {
    let protected = Router::new()
        .route("/api/tmux", get(terminal::list_tmux))
        .route("/ws/term", get(terminal::ws_terminal))
        .route("/api/vnc/status", get(vnc::vnc_status))
        .route("/api/vnc/start", post(vnc::vnc_start))
        .route("/api/vnc/stop", post(vnc::vnc_stop))
        .route("/api/vnc/mode", post(vnc::vnc_set_mode))
        .route("/ws/vnc", get(vnc::ws_vnc))
        .route("/ws/remote", get(remote::ws_remote))
        .route("/api/remote/status", get(remote::get_status))
        .route("/api/remote/volume", post(remote::set_volume))
        .route("/api/remote/brightness", post(remote::set_brightness))
        .route("/api/audio/status", get(audio::get_status))
        .route("/api/audio/stop", post(audio::stop_audio))
        .route("/ws/audio", get(audio::ws_audio))
        .route("/ws/mic", get(mic::ws_mic))
        .route("/api/hypr/state", get(hypr::get_state))
        .route("/api/hypr/action", post(hypr::run_action))
        .route("/api/files", get(files::list_files))
        .route("/api/file", get(files::read_file))
        .route("/api/git", get(files::git_info))
        .route("/api/ports", get(ports::list_ports))
        .route("/api/ports/bridge/{port}", post(ports::start_bridge))
        .route("/api/ports/bridge/{port}", delete(ports::stop_bridge))
        .route("/preview/{port}", any(ports::preview_root))
        .route("/preview/{port}/", any(ports::preview_root))
        .route("/preview/{port}/{*path}", any(ports::preview_path))
        .route("/api/system", get(system::get_system))
        .route("/api/system/action", post(system::run_action))
        .route("/api/notify/config", get(notify::get_config))
        .route("/api/notify/config", post(notify::update_config))
        .route("/api/notify/send", post(notify::send_notification))
        .layer(middleware::from_fn_with_state(
            Arc::clone(&state),
            require_auth,
        ));

    Router::new()
        .route("/api/me", get(auth::me))
        .route("/api/login", post(auth::login))
        .route("/api/logout", post(auth::logout))
        .merge(protected)
        .fallback(serve_embedded_asset)
        .layer(middleware::from_fn(security_headers))
        .layer(CompressionLayer::new())
        .with_state(state)
}

async fn serve_embedded_asset(uri: Uri) -> Response {
    let req_path = uri.path().trim_start_matches('/');
    let path = if req_path.is_empty() {
        "index.html"
    } else {
        req_path
    };

    if let Some(file) = WebAssets::get(path) {
        let mime = mime_guess::from_path(path).first_or_octet_stream();
        let cache = if path == "index.html" {
            "no-cache, no-store, must-revalidate"
        } else if path.starts_with("assets/") {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        return (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, mime.as_ref()),
                (header::CACHE_CONTROL, cache),
            ],
            file.data,
        )
            .into_response();
    }

    if !path.starts_with("api/")
        && !path.starts_with("ws/")
        && !path.starts_with("preview/")
        && let Some(index) = WebAssets::get("index.html")
    {
        return (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                (header::CACHE_CONTROL, "no-cache, no-store, must-revalidate"),
            ],
            index.data,
        )
            .into_response();
    }

    StatusCode::NOT_FOUND.into_response()
}
