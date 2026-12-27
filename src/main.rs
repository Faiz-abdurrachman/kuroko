mod auth;
mod config;
mod env_detect;
mod error;
mod routes;
mod state;
mod wayland_input;

use anyhow::{Context, Result};
use std::net::SocketAddr;
use tokio::net::TcpListener;
use tracing::info;

use crate::{
    config::Config,
    env_detect::query_tailscale,
    routes::{build_router, notify::send_telegram_message},
    state::AppState,
};

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();

    let (cfg, cfg_path, created) = Config::load_or_create()?;

    if args.iter().any(|a| a == "--print-pin") {
        println!("{}", cfg.pin);
        return Ok(());
    }

    if args.get(1).map(String::as_str) == Some("notify") {
        let msg = if args.len() > 2 {
            args[2..].join(" ")
        } else {
            "Task completed on desktop.".to_owned()
        };
        let (Some(token), Some(chat_id)) = (
            cfg.telegram_bot_token.as_deref().filter(|s| !s.is_empty()),
            cfg.telegram_chat_id.as_deref().filter(|s| !s.is_empty()),
        ) else {
            anyhow::bail!(
                "Telegram is not configured. Set telegram_bot_token & telegram_chat_id in {}",
                cfg_path.display()
            );
        };
        let client = reqwest::Client::new();
        send_telegram_message(&client, token, chat_id, &msg)
            .await
            .map_err(|e| anyhow::anyhow!(e.to_string()))?;
        println!("Telegram notification sent.");
        return Ok(());
    }

    if args.iter().any(|a| a == "--info") {
        let ts = query_tailscale().await;
        println!("Config   : {}", cfg_path.display());
        println!("Port     : {}", cfg.port);
        println!("PIN      : {}", cfg.pin);
        if let Some(ip) = &ts.ip {
            println!("Tailscale: http://{ip}:{}/?pair={}", cfg.port, cfg.pin);
        } else {
            println!("Tailscale: not logged in (run: sudo tailscale up)");
        }
        if let Some(dns) = &ts.dns_name {
            println!("MagicDNS : https://{dns}/?pair={}", cfg.pin);
        }
        println!("Local    : http://127.0.0.1:{}", cfg.port);
        return Ok(());
    }

    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "kuroko=info,tower_http=warn".into()),
        )
        .init();

    if created {
        info!("Generated new config at {}", cfg_path.display());
    }

    let bind_str = format!("{}:{}", cfg.bind_addr, cfg.port);
    let addr: SocketAddr = bind_str
        .parse()
        .with_context(|| format!("invalid bind address {bind_str}"))?;

    let state = AppState::new(cfg.clone(), cfg_path.clone());
    let router = build_router(state.clone());

    let listener = NoDelayListener(
        TcpListener::bind(addr)
            .await
            .with_context(|| format!("failed binding {addr}"))?,
    );

    let ts = query_tailscale().await;
    info!("Kuroko listening on http://{addr}");
    info!("Config path: {}", cfg_path.display());
    if let Some(ip) = ts.ip {
        info!("Tailscale URL: http://{ip}:{}", cfg.port);
    }
    if let Some(dns) = ts.dns_name {
        info!("Tailscale MagicDNS: https://{dns}");
    }

    let shutdown_state = state.clone();
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            shutdown_signal().await;
            info!("Shutting down Kuroko cleanly...");
            shutdown_state.cleanup().await;
        })
        .await
        .context("server exited with error")?;

    Ok(())
}

struct NoDelayListener(TcpListener);

impl axum::serve::Listener for NoDelayListener {
    type Io = tokio::net::TcpStream;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        let (stream, addr) = axum::serve::Listener::accept(&mut self.0).await;
        let _ = stream.set_nodelay(true);
        (stream, addr)
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        self.0.local_addr()
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}
