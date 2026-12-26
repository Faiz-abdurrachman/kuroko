use axum::{
    Json,
    extract::{Query, State},
};
use serde::{Deserialize, Serialize};
use std::{fs, path::Path, sync::Arc};
use tokio::process::Command;

use crate::{config::resolve_scoped_path, error::AppError, state::AppState};

const MAX_FILE_READ_BYTES: usize = 256 * 1024;

#[derive(Debug, Deserialize)]
pub struct PathQuery {
    pub path: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
}

#[derive(Debug, Serialize)]
pub struct FilesResponse {
    pub path: String,
    pub parent: Option<String>,
    pub is_git_repo: bool,
    pub entries: Vec<FileEntry>,
}

#[derive(Debug, Serialize)]
pub struct FileContentResponse {
    pub path: String,
    pub size: u64,
    pub truncated: bool,
    pub content: String,
}

#[derive(Debug, Serialize)]
pub struct GitResponse {
    pub branch: String,
    pub status: String,
    pub diff: String,
}

fn to_display_path(root: &Path, target: &Path) -> String {
    if let Ok(rel) = target.strip_prefix(root) {
        if rel.as_os_str().is_empty() {
            return "~".to_owned();
        }
        return format!("~/{}", rel.display());
    }
    target.display().to_string()
}

pub async fn list_files(
    State(state): State<Arc<AppState>>,
    Query(query): Query<PathQuery>,
) -> Result<Json<FilesResponse>, AppError> {
    let root = state.config.canonical_root()?;
    let target = resolve_scoped_path(&root, query.path.as_deref())?;

    if !target.is_dir() {
        return Err(AppError::BadRequest("Path is not a directory".to_owned()));
    }

    let is_git_repo = target.join(".git").exists();
    let parent = if target == root {
        None
    } else {
        target
            .parent()
            .filter(|p| p.starts_with(&root))
            .map(|p| to_display_path(&root, p))
    };

    let target_clone = target.clone();
    let root_clone = root.clone();
    let entries = tokio::task::spawn_blocking(move || -> Result<Vec<FileEntry>, std::io::Error> {
        let mut items = Vec::new();
        for entry in fs::read_dir(&target_clone)?.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            // Skip heavy hidden system noise except .env / .git / .config
            if name == "node_modules" || name == "target" {
                items.push(FileEntry {
                    path: to_display_path(&root_clone, &entry.path()),
                    name,
                    is_dir: true,
                    size: 0,
                });
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            items.push(FileEntry {
                path: to_display_path(&root_clone, &entry.path()),
                name,
                is_dir: meta.is_dir(),
                size: if meta.is_dir() { 0 } else { meta.len() },
            });
        }
        items.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        Ok(items)
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))??;

    Ok(Json(FilesResponse {
        path: to_display_path(&root, &target),
        parent,
        is_git_repo,
        entries,
    }))
}

pub async fn read_file(
    State(state): State<Arc<AppState>>,
    Query(query): Query<PathQuery>,
) -> Result<Json<FileContentResponse>, AppError> {
    let root = state.config.canonical_root()?;
    let target = resolve_scoped_path(&root, query.path.as_deref())?;

    if !target.is_file() {
        return Err(AppError::BadRequest("Path is not a file".to_owned()));
    }

    let display = to_display_path(&root, &target);
    let (size, truncated, content) = tokio::task::spawn_blocking(move || {
        use std::io::Read;
        let meta = fs::metadata(&target)?;
        let size = meta.len();
        let mut file = fs::File::open(&target)?;
        let mut buf = Vec::with_capacity((size as usize).min(MAX_FILE_READ_BYTES));
        file.by_ref()
            .take(MAX_FILE_READ_BYTES as u64)
            .read_to_end(&mut buf)?;

        if buf.contains(&0) {
            return Ok::<_, std::io::Error>((
                size,
                false,
                "[Binary file — preview disabled]".to_owned(),
            ));
        }

        let truncated = size > MAX_FILE_READ_BYTES as u64;
        let content = String::from_utf8_lossy(&buf).into_owned();
        Ok((size, truncated, content))
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))??;

    Ok(Json(FileContentResponse {
        path: display,
        size,
        truncated,
        content,
    }))
}

pub async fn git_info(
    State(state): State<Arc<AppState>>,
    Query(query): Query<PathQuery>,
) -> Result<Json<GitResponse>, AppError> {
    let root = state.config.canonical_root()?;
    let target = resolve_scoped_path(&root, query.path.as_deref())?;

    let branch_out = Command::new("git")
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .current_dir(&target)
        .output()
        .await?;
    if !branch_out.status.success() {
        return Err(AppError::BadRequest("Not a git repository".to_owned()));
    }

    let status_out = Command::new("git")
        .args(["status", "--short", "--branch"])
        .current_dir(&target)
        .output()
        .await?;

    let diff_out = Command::new("git")
        .args(["diff", "--no-color"])
        .current_dir(&target)
        .output()
        .await?;

    let mut diff = String::from_utf8_lossy(&diff_out.stdout).into_owned();
    if diff.len() > MAX_FILE_READ_BYTES {
        diff.truncate(MAX_FILE_READ_BYTES);
        diff.push_str("\n\n... [diff truncated at 256 KB]");
    }

    Ok(Json(GitResponse {
        branch: String::from_utf8_lossy(&branch_out.stdout).trim().to_owned(),
        status: String::from_utf8_lossy(&status_out.stdout).into_owned(),
        diff,
    }))
}
