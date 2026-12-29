use axum::{
    Json,
    extract::{Query, State},
};
use serde::{Deserialize, Serialize};
use std::{fs, path::Path, sync::Arc, time::Duration};
use tokio::{io::AsyncReadExt, process::Command};

use crate::{config::resolve_scoped_path, error::AppError, state::AppState};

const MAX_FILE_READ_BYTES: usize = 256 * 1024;
const MAX_DIR_ENTRIES: usize = 2000;
const GIT_TIMEOUT: Duration = Duration::from_secs(5);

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

fn truncate_utf8(s: &mut String, max_bytes: usize) {
    if s.len() <= max_bytes {
        return;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s.truncate(end);
}

async fn run_git_bounded(
    target: &Path,
    ceiling: Option<&Path>,
    args: &[&str],
    max_bytes: usize,
) -> Result<(bool, Vec<u8>, bool), AppError> {
    let mut cmd = Command::new("git");
    cmd.args([
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
    ])
    .args(args)
    .current_dir(target)
    .stdin(std::process::Stdio::null())
    .stdout(std::process::Stdio::piped())
    .stderr(std::process::Stdio::null())
    .kill_on_drop(true);
    if let Some(c) = ceiling {
        cmd.env("GIT_CEILING_DIRECTORIES", c);
    }

    let mut child = cmd.spawn().map_err(|e| AppError::Internal(e.to_string()))?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| AppError::Internal("missing git stdout".to_owned()))?;

    let read_res = tokio::time::timeout(GIT_TIMEOUT, async {
        let mut buf = Vec::with_capacity(max_bytes.min(16 * 1024));
        let mut limited = (&mut stdout).take((max_bytes + 1) as u64);
        limited.read_to_end(&mut buf).await?;
        let status = child.wait().await?;
        Ok::<_, std::io::Error>((status.success(), buf))
    })
    .await;

    let (ok, mut buf) = match read_res {
        Ok(Ok(pair)) => pair,
        Ok(Err(e)) => return Err(AppError::Internal(e.to_string())),
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err(AppError::BadRequest("Git command timed out".to_owned()));
        }
    };

    let truncated = buf.len() > max_bytes;
    if truncated {
        buf.truncate(max_bytes);
    }
    Ok((ok, buf, truncated))
}

pub async fn list_files(
    State(state): State<Arc<AppState>>,
    Query(query): Query<PathQuery>,
) -> Result<Json<FilesResponse>, AppError> {
    let root = state
        .config
        .canonical_root()
        .map_err(|e| AppError::Internal(e.to_string()))?;
    let root_for_resolve = root.clone();
    let path_arg = query.path;
    let target = tokio::task::spawn_blocking(move || {
        resolve_scoped_path(&root_for_resolve, path_arg.as_deref())
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))??;

    let target_clone = target.clone();
    let root_clone = root.clone();
    let (is_git_repo, entries) = tokio::task::spawn_blocking(
        move || -> Result<(bool, Vec<FileEntry>), AppError> {
            let meta = fs::symlink_metadata(&target_clone)
                .map_err(|e| AppError::Internal(e.to_string()))?;
            if !meta.is_dir() {
                return Err(AppError::BadRequest("Path is not a directory".to_owned()));
            }
            let is_git = target_clone.join(".git").exists();
            let mut items = Vec::new();
            for entry in fs::read_dir(&target_clone)
                .map_err(|e| AppError::Internal(e.to_string()))?
                .flatten()
            {
                if items.len() >= MAX_DIR_ENTRIES {
                    break;
                }
                let name = entry.file_name().to_string_lossy().to_string();
                let Ok(lmeta) = fs::symlink_metadata(entry.path()) else {
                    continue;
                };
                if name == "node_modules" || name == "target" {
                    items.push(FileEntry {
                        path: to_display_path(&root_clone, &entry.path()),
                        name,
                        is_dir: lmeta.is_dir(),
                        size: 0,
                    });
                    continue;
                }
                items.push(FileEntry {
                    path: to_display_path(&root_clone, &entry.path()),
                    name,
                    is_dir: lmeta.is_dir(),
                    size: if lmeta.is_dir() { 0 } else { lmeta.len() },
                });
            }
            items.sort_by(|a, b| {
                b.is_dir
                    .cmp(&a.is_dir)
                    .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            });
            Ok((is_git, items))
        },
    )
    .await
    .map_err(|e| AppError::Internal(e.to_string()))??;

    let parent = if target == root {
        None
    } else {
        target
            .parent()
            .filter(|p| p.starts_with(&root))
            .map(|p| to_display_path(&root, p))
    };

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
    let root = state
        .config
        .canonical_root()
        .map_err(|e| AppError::Internal(e.to_string()))?;
    let root_for_resolve = root.clone();
    let path_arg = query.path;
    let target = tokio::task::spawn_blocking(move || {
        resolve_scoped_path(&root_for_resolve, path_arg.as_deref())
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))??;

    let display = to_display_path(&root, &target);
    let (size, truncated, content) = tokio::task::spawn_blocking(move || {
        use std::io::Read;
        #[cfg(unix)]
        let mut file = {
            use std::os::unix::fs::OpenOptionsExt;
            fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(&target)
                .map_err(|e| AppError::BadRequest(format!("Cannot open file: {e}")))?
        };
        #[cfg(not(unix))]
        let mut file = fs::File::open(&target)
            .map_err(|e| AppError::BadRequest(format!("Cannot open file: {e}")))?;

        let meta = file
            .metadata()
            .map_err(|e| AppError::Internal(e.to_string()))?;
        if !meta.is_file() {
            return Err(AppError::BadRequest("Path is not a file".to_owned()));
        }
        let size = meta.len();
        let mut buf = Vec::with_capacity((size as usize).min(MAX_FILE_READ_BYTES));
        file.by_ref()
            .take(MAX_FILE_READ_BYTES as u64)
            .read_to_end(&mut buf)
            .map_err(|e| AppError::Internal(e.to_string()))?;

        if buf.contains(&0) {
            return Ok((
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
    let root = state
        .config
        .canonical_root()
        .map_err(|e| AppError::Internal(e.to_string()))?;
    let root_for_resolve = root.clone();
    let path_arg = query.path;
    let target = tokio::task::spawn_blocking(move || {
        resolve_scoped_path(&root_for_resolve, path_arg.as_deref())
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))??;

    let is_dir = tokio::task::spawn_blocking({
        let t = target.clone();
        move || fs::symlink_metadata(&t).map(|m| m.is_dir()).unwrap_or(false)
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?;
    if !is_dir {
        return Err(AppError::BadRequest("Path is not a directory".to_owned()));
    }

    let ceiling = root.parent();
    let (ok, branch_buf, _) =
        run_git_bounded(&target, ceiling, &["rev-parse", "--abbrev-ref", "HEAD"], 4096).await?;
    if !ok {
        return Err(AppError::BadRequest("Not a git repository".to_owned()));
    }

    let (_, status_buf, _) = run_git_bounded(
        &target,
        ceiling,
        &["--no-optional-locks", "status", "--short", "--branch"],
        MAX_FILE_READ_BYTES,
    )
    .await?;

    let (_, diff_buf, truncated) = run_git_bounded(
        &target,
        ceiling,
        &["diff", "--no-color", "--no-ext-diff", "--no-textconv"],
        MAX_FILE_READ_BYTES,
    )
    .await?;

    let mut diff = String::from_utf8_lossy(&diff_buf).into_owned();
    if truncated {
        truncate_utf8(&mut diff, MAX_FILE_READ_BYTES);
        diff.push_str("\n\n... [diff truncated at 256 KB]");
    }

    Ok(Json(GitResponse {
        branch: String::from_utf8_lossy(&branch_buf).trim().to_owned(),
        status: String::from_utf8_lossy(&status_buf).into_owned(),
        diff,
    }))
}
