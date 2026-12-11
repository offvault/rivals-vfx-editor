//! Persistent Crash-Isolated Worker Process Manager (`RivalsVfxWorker.exe`)
//!
//! Keeps a single warm `.NET` worker alive across operations with cached `FZenPackageContext`
//! and `Usmap` schemas, eliminating cold CLI spawns (`run_uasset_tool_cli`) and Double-JSON
//! serialization while preserving crash isolation from untrusted/patched UE5 binaries.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

pub struct WorkerProcess {
    pub child: Child,
    pub stdin: ChildStdin,
    pub stdout: BufReader<ChildStdout>,
    pub exe_path: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RgbaValue {
    #[serde(rename = "R")]
    pub r: f64,
    #[serde(rename = "G")]
    pub g: f64,
    #[serde(rename = "B")]
    pub b: f64,
    #[serde(rename = "A")]
    pub a: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedColorParam {
    pub id: String,
    pub file_name: String,
    pub param_name: String,
    pub path: Vec<serde_json::Value>,
    pub rgba: RgbaValue,
    pub original_rgba: RgbaValue,
    pub relative_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssetPatchEdit {
    pub path: Vec<serde_json::Value>,
    pub rgba: RgbaValue,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssetPatchJob {
    pub source_uasset: String,
    pub output_uasset: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dump_json_path: Option<String>,
    pub edits: Vec<AssetPatchEdit>,
}

/// Resolve the preferred worker executable (`RivalsVfxWorker.exe` first, legacy `UAssetTool.exe` fallback).
pub fn resolve_worker_path(app: &AppHandle) -> PathBuf {
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Ok(exe_path) = std::env::current_exe()
        && let Some(exe_dir) = exe_path.parent()
    {
        // Next to executable (portable / release bundle)
        candidates.push(exe_dir.join("tools").join("RivalsVfxWorker.exe"));
        candidates.push(exe_dir.join("RivalsVfxWorker.exe"));

        // Dev tree walk up to repo root
        let mut dir = Some(exe_dir);
        for _ in 0..4 {
            if let Some(d) = dir {
                candidates.push(
                    d.join("tools-src")
                        .join("RivalsVfxWorker")
                        .join("bin")
                        .join("Release")
                        .join("net8.0")
                        .join("win-x64")
                        .join("publish")
                        .join("RivalsVfxWorker.exe"),
                );
                candidates.push(
                    d.join("tools-src")
                        .join("RivalsVfxWorker")
                        .join("bin")
                        .join("Release")
                        .join("net8.0")
                        .join("RivalsVfxWorker.exe"),
                );
                candidates.push(d.join("tools").join("RivalsVfxWorker.exe"));
                candidates.push(
                    d.join("UAssetToolRivals")
                        .join("src")
                        .join("UAssetTool")
                        .join("bin")
                        .join("Release")
                        .join("net8.0")
                        .join("win-x64")
                        .join("publish")
                        .join("UAssetTool.exe"),
                );
                candidates.push(
                    d.join("UAssetToolRivals")
                        .join("src")
                        .join("UAssetTool")
                        .join("bin")
                        .join("Release")
                        .join("net8.0")
                        .join("UAssetTool.exe"),
                );
                dir = d.parent();
            }
        }

        // Legacy fallback next to exe
        candidates.push(exe_dir.join("tools").join("UAssetTool.exe"));
        candidates.push(exe_dir.join("UAssetTool.exe"));
    }

    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push(res_dir.join("tools").join("RivalsVfxWorker.exe"));
        candidates.push(res_dir.join("tools").join("UAssetTool.exe"));
    }

    for c in &candidates {
        if c.exists() {
            return c.clone();
        }
    }

    candidates
        .into_iter()
        .next()
        .unwrap_or_else(|| PathBuf::from("tools/RivalsVfxWorker.exe"))
}

pub fn is_sota_worker(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.to_ascii_lowercase().contains("rivalsvfxworker"))
}

pub async fn get_or_spawn<'a>(
    slot: &'a mut Option<WorkerProcess>,
    exe_path: &Path,
) -> Result<&'a mut WorkerProcess, String> {
    let needs_spawn = match slot.as_mut() {
        Some(proc) => {
            if proc.exe_path != exe_path {
                true
            } else {
                match proc.child.try_wait() {
                    Ok(None) => false,
                    Ok(Some(_)) | Err(_) => true,
                }
            }
        }
        None => true,
    };

    if needs_spawn {
        if let Some(mut old) = slot.take() {
            let _ = old.child.kill().await;
        }
        *slot = Some(spawn_worker(exe_path).await?);
    }

    Ok(slot.as_mut().expect("worker just spawned"))
}

async fn spawn_worker(exe_path: &Path) -> Result<WorkerProcess, String> {
    if !exe_path.exists() {
        return Err(format!("Worker executable not found at {:?}", exe_path));
    }
    let mut cmd = Command::new(exe_path);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn worker {:?}: {e}", exe_path))?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Failed to capture worker stdin".to_string())?;
    let stdout = BufReader::with_capacity(
        256 * 1024,
        child
            .stdout
            .take()
            .ok_or_else(|| "Failed to capture worker stdout".to_string())?,
    );

    Ok(WorkerProcess {
        child,
        stdin,
        stdout,
        exe_path: exe_path.to_path_buf(),
    })
}

/// Send one JSON request to the persistent worker; automatically retries once on unexpected worker exit.
pub async fn send_request_with_retry(
    slot: &mut Option<WorkerProcess>,
    exe_path: &Path,
    request: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    for attempt in 0..2 {
        let proc = get_or_spawn(slot, exe_path).await?;
        match send_raw(proc, request).await {
            Ok(resp) => return Ok(resp),
            Err(err) if attempt == 0 => {
                crate::telemetry::log_warn(format!(
                    "[Worker] Request failed ({err}), recycling crash-isolated worker and retrying..."
                ));
                if let Some(mut old) = slot.take() {
                    let _ = old.child.kill().await;
                }
            }
            Err(err) => return Err(err),
        }
    }
    Err("Worker retry loop exhausted".to_string())
}

async fn send_raw(
    proc: &mut WorkerProcess,
    request: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let mut bytes = serde_json::to_vec(request).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    proc.stdin
        .write_all(&bytes)
        .await
        .map_err(|e| format!("Failed writing worker stdin: {e}"))?;
    proc.stdin
        .flush()
        .await
        .map_err(|e| format!("Failed flushing worker stdin: {e}"))?;

    let mut line = String::new();
    loop {
        line.clear();
        let n = proc
            .stdout
            .read_line(&mut line)
            .await
            .map_err(|e| format!("Failed reading worker stdout: {e}"))?;
        if n == 0 {
            return Err("Worker process closed stdout unexpectedly".to_string());
        }
        let trimmed = line.trim();
        if trimmed.starts_with('{') {
            return serde_json::from_str(trimmed).map_err(|e| {
                let preview: String = trimmed.chars().take(240).collect();
                format!("Failed parsing worker response JSON: {e} (preview: {preview})")
            });
        }
    }
}
