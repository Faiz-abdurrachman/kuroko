use anyhow::{Context, Result};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
};

/// Persistent configuration stored with 0600 permissions at ~/.config/kuroko/config.toml.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Config {
    pub bind_addr: String,
    pub port: u16,
    pub pin: String,
    pub hmac_secret: String,
    pub root_dir: PathBuf,
    pub vnc_port: u16,
    #[serde(default)]
    pub telegram_bot_token: Option<String>,
    #[serde(default)]
    pub telegram_chat_id: Option<String>,
    #[serde(default)]
    pub voice_trigger_cmd: Option<String>,
}

impl Config {
    /// Load existing config or generate a fresh one with 0600 permissions.
    pub fn load_or_create() -> Result<(Self, PathBuf, bool)> {
        let home = home_dir()?;
        let config_dir = home.join(".config").join("kuroko");
        let config_path = config_dir.join("config.toml");

        if config_path.exists() {
            let raw = fs::read_to_string(&config_path)
                .with_context(|| format!("failed reading {}", config_path.display()))?;
            let cfg: Self = toml::from_str(&raw)
                .with_context(|| format!("failed parsing {}", config_path.display()))?;
            return Ok((cfg, config_path, false));
        }

        fs::create_dir_all(&config_dir)
            .with_context(|| format!("failed creating {}", config_dir.display()))?;

        let cfg = Self {
            bind_addr: "0.0.0.0".to_owned(),
            port: 8787,
            pin: generate_pin(),
            hmac_secret: generate_secret(),
            root_dir: home,
            vnc_port: 5900,
            telegram_bot_token: None,
            telegram_chat_id: None,
            voice_trigger_cmd: None,
        };

        cfg.save(&config_path)?;
        Ok((cfg, config_path, true))
    }

    /// Persist config safely with owner-only (0600) permissions.
    pub fn save(&self, path: &Path) -> Result<()> {
        let serialized = toml::to_string_pretty(self).context("failed serializing config")?;
        fs::write(path, serialized)
            .with_context(|| format!("failed writing {}", path.display()))?;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .with_context(|| format!("failed chmod 0600 {}", path.display()))?;
        Ok(())
    }

    pub fn canonical_root(&self) -> Result<PathBuf> {
        fs::canonicalize(&self.root_dir)
            .with_context(|| format!("failed canonicalizing root {}", self.root_dir.display()))
    }
}

pub fn home_dir() -> Result<PathBuf> {
    if let Ok(h) = std::env::var("HOME")
        && !h.is_empty()
    {
        return Ok(PathBuf::from(h));
    }
    anyhow::bail!("HOME environment variable is not set")
}

/// Resolve a user-supplied relative or home-scoped path and guarantee it stays within `root`.
pub fn resolve_scoped_path(
    root: &Path,
    input: Option<&str>,
) -> Result<PathBuf, crate::error::AppError> {
    let canonical_root =
        fs::canonicalize(root).map_err(|e| crate::error::AppError::Internal(e.to_string()))?;

    let target = match input {
        None | Some("") | Some("~") => canonical_root.clone(),
        Some(raw) => {
            let trimmed = raw.trim();
            if let Some(rest) = trimmed.strip_prefix("~/") {
                canonical_root.join(rest)
            } else if Path::new(trimmed).is_absolute() {
                PathBuf::from(trimmed)
            } else {
                canonical_root.join(trimmed)
            }
        }
    };

    let canonical_target = fs::canonicalize(&target).map_err(|_| {
        crate::error::AppError::NotFound(format!("Path not found: {}", target.display()))
    })?;

    if !canonical_target.starts_with(&canonical_root) {
        return Err(crate::error::AppError::Forbidden(
            "Access outside home directory is blocked".to_owned(),
        ));
    }

    Ok(canonical_target)
}

fn generate_pin() -> String {
    let mut rng = rand::rng();
    let num: u32 = rng.random_range(100_000..1_000_000);
    num.to_string()
}

fn generate_secret() -> String {
    let mut rng = rand::rng();
    let mut bytes = [0u8; 32];
    rng.fill(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_scoped_path_blocks_parent_escape() {
        let root = home_dir().unwrap();
        let res = resolve_scoped_path(&root, Some("/etc/passwd"));
        assert!(matches!(res, Err(crate::error::AppError::Forbidden(_))));
    }

    #[test]
    fn generated_pin_is_six_digits() {
        let pin = generate_pin();
        assert_eq!(pin.len(), 6);
        assert!(pin.chars().all(|c| c.is_ascii_digit()));
    }
}
