//! High-Performance SOTA VFX Pipeline (`fast_pipeline.rs`)
//!
//! Eliminates Double-JSON serialization and loose temp-file sprawl:
//! - Uses `RivalsVfxWorker` (`extract_iostore_cached` + `extract_vfx_params` + `patch_vfx_assets`)
//! - Persists only active raw `.uasset`/`.uexp` blobs + parsed `ColorParam` indexes in Zstd SQLite (`cache_store`)
//! - Streams ordered progress events over `tauri::ipc::Channel`
//! - Packages IoStore `.utoc`/`.ucas`/`.pak` and clean `.zip` archives with zero cold CLI spawns

use crate::cache_store;
use crate::telemetry;
use crate::worker::{
    self, AssetPatchEdit, AssetPatchJob, ExtractedColorParam,
};
use crate::{AppState, ModPackageResult, create_zip_archive, find_files_recursive};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::time::Instant;
use tauri::ipc::Channel;
use tauri::{AppHandle, State};

const HERO_EXTRACT_SCHEMA_VERSION: &str = "full_v4";

const MANUAL_EXTRACT_PARAM_CHUNK: usize = 2000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FastProgressEvent {
    pub stage: String,
    pub current: usize,
    pub total: usize,
    pub message: String,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FastVfxLoadResult {
    pub hero_id: String,
    pub cache_scope: String,
    pub params: Vec<ExtractedColorParam>,
    /// Maps UI display `relativePath` (e.g. `1066/Materials/...json`) -> exact cache DB key (`Marvel/Content/...uasset`)
    pub asset_key_map: HashMap<String, String>,
    pub active_asset_keys: Vec<String>,
    pub cached: bool,
    pub pruned_count: usize,
    pub elapsed_ms: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetPatchPayload {
    pub relative_path: String,
    #[serde(default)]
    pub cache_key: Option<String>,
    #[serde(default)]
    pub source_uasset: Option<String>,
    pub edits: Vec<AssetPatchEdit>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FastModPackageOptions {
    pub mod_name: String,
    pub output_dir: String,
    /// `"vfx:<heroId>"`, `"ko:<heroId>"`, `"manual"`, or `"disk"`
    pub cache_scope: String,
    /// `"iostore"` or `"raw_uassets"`
    pub target_format: String,
    pub compress: bool,
    pub create_zip: bool,
    #[serde(default)]
    pub bundle_name: Option<String>,
    #[serde(default)]
    pub pak_ready: bool,
    #[serde(default)]
    pub export_json_dumps: bool,
    pub assets: Vec<AssetPatchPayload>,
}

fn send_progress(
    on_progress: &Channel<FastProgressEvent>,
    stage: &str,
    current: usize,
    total: usize,
    message: impl Into<String>,
    done: bool,
) {
    let _ = on_progress.send(FastProgressEvent {
        stage: stage.to_string(),
        current,
        total,
        message: message.into(),
        done,
    });
}

fn scope_to_db_path(scope: &str) -> Option<PathBuf> {
    if let Some(hero_id) = scope.strip_prefix("vfx:") {
        Some(cache_store::hero_db_path(hero_id, false))
    } else if let Some(hero_id) = scope.strip_prefix("ko:") {
        Some(cache_store::hero_db_path(hero_id, true))
    } else if scope == "manual" {
        Some(cache_store::manual_db_path())
    } else {
        None
    }
}

fn to_hero_display_relative_path(raw_rel: &str, hero_id: &str) -> String {
    let norm = raw_rel.replace('\\', "/");
    if hero_id.is_empty() || hero_id == "manual" {
        return norm;
    }
    let parts: Vec<&str> = norm.split('/').collect();
    if let Some(custom_idx) = parts.iter().position(|p| *p == "Custom")
        && custom_idx + 1 < parts.len()
    {
        return parts[custom_idx + 1..].join("/");
    }
    if let Some(chars_idx) = parts.iter().position(|p| *p == "Characters")
        && let Some(rel_hero_idx) = parts[chars_idx + 1..].iter().position(|p| *p == hero_id)
    {
        return parts[chars_idx + 1 + rel_hero_idx..].join("/");
    }
    if let Some(hero_idx) = parts.iter().rposition(|p| *p == hero_id) {
        return parts[hero_idx..].join("/");
    }
    norm
}

fn rewrite_hero_params_and_map(
    params: &mut [ExtractedColorParam],
    hero_id: &str,
) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for p in params.iter_mut() {
        let db_key = cache_store::normalize_asset_key(&p.relative_path);
        let display_rel = to_hero_display_relative_path(&p.relative_path, hero_id);
        if display_rel != p.relative_path {
            if let Some(suffix) = p.id.strip_prefix(&p.relative_path) {
                p.id = format!("{display_rel}{suffix}");
            }
            p.relative_path = display_rel.clone();
        }
        map.entry(display_rel).or_insert(db_key);
    }
    map
}

fn compute_pak_ready_rel_path(rel_key: &str, mod_name: &str, pak_ready: bool) -> String {
    let normalized = rel_key.replace('\\', "/").trim_start_matches('/').to_string();
    let with_uasset = if normalized.to_ascii_lowercase().ends_with(".json") {
        format!("{}.uasset", &normalized[..normalized.len() - 5])
    } else if normalized.to_ascii_lowercase().ends_with(".uasset") {
        normalized
    } else {
        format!("{normalized}.uasset")
    };

    if !pak_ready {
        return with_uasset;
    }

    let lower = with_uasset.to_ascii_lowercase();
    if lower.starts_with("marvel/content/")
        || lower.starts_with("marvel/plugins/")
        || lower.starts_with("engine/content/")
    {
        return with_uasset;
    }

    if let Some(idx) = lower.find("marvel/vfx/") {
        return format!("Marvel/Content/{}", &with_uasset[idx..]);
    }
    if let Some(idx) = lower.find("marvel/ui/") {
        return format!("Marvel/Content/{}", &with_uasset[idx..]);
    }
    if let Some(idx) = lower.find("vfx/materials/") {
        return format!("Marvel/Content/Marvel/{}", &with_uasset[idx..]);
    }
    if let Some(idx) = lower.find("characters/") {
        return format!("Marvel/Content/Marvel/VFX/Materials/{}", &with_uasset[idx..]);
    }

    // Fallback: preserve relative structure under Marvel/Content/Marvel/VFX/Materials/Characters/
    if let Some(stripped) = with_uasset.strip_prefix(mod_name) {
        stripped.trim_start_matches('/').to_string()
    } else {
        format!("Marvel/Content/Marvel/VFX/Materials/Characters/{with_uasset}")
    }
}

#[tauri::command]
pub async fn load_hero_vfx_fast(
    app: AppHandle,
    state: State<'_, AppState>,
    hero_id: String,
    ko_mode: Option<bool>,
    force_refresh: Option<bool>,
    on_progress: Channel<FastProgressEvent>,
) -> Result<FastVfxLoadResult, String> {
    let t0 = Instant::now();
    let is_ko = ko_mode.unwrap_or(false);
    let should_force = force_refresh.unwrap_or(false);
    let scope = if is_ko {
        format!("ko:{hero_id}")
    } else {
        format!("vfx:{hero_id}")
    };
    let db_path = cache_store::hero_db_path(&hero_id, is_ko);

    let (paks_path, usmap_path, filter_dict) = {
        let settings = state.settings.lock().map_err(|e| e.to_string())?;
        (
            settings.paks_path.clone(),
            settings.usmap_path.clone(),
            settings.filter_dictionary.clone(),
        )
    };

    let filter_json = serde_json::to_string(&filter_dict).unwrap_or_default();
    let usmap_sig = cache_store::file_signature(usmap_path.as_deref());
    let params_cache_key =
        cache_store::hash_key(&[&usmap_sig, &filter_json, HERO_EXTRACT_SCHEMA_VERSION]);

    // Auto-invalidate stale partial v3 caches (which excluded Lobby/MVP/Emote VFX)
    let is_current_schema = cache_store::get_meta(&db_path, "extract_version")
        .ok()
        .flatten()
        .as_deref()
        == Some(HERO_EXTRACT_SCHEMA_VERSION);

    if should_force || (db_path.exists() && !is_current_schema) {
        let _ = cache_store::unlink_db(&db_path);
    }

    // Fast Path 1: Instant SQLite Zstd params cache hit (< 30 ms!)
    if !should_force
        && let Ok(Some(cached_bytes)) = cache_store::load_parsed_params(&db_path, &params_cache_key)
        && let Ok((params, asset_key_map)) =
            serde_json::from_slice::<(Vec<ExtractedColorParam>, HashMap<String, String>)>(&cached_bytes)
    {
        let active_keys = cache_store::list_cached_asset_keys(&db_path).unwrap_or_default();
        let elapsed_ms = t0.elapsed().as_millis() as u64;
        telemetry::log_info(format!(
            "[Hero {hero_id}] Instant SQLite cache hit: {} color params ({} active assets) in {elapsed_ms}ms",
            params.len(),
            active_keys.len()
        ));
        send_progress(
            &on_progress,
            "done",
            1,
            1,
            format!("Loaded Hero {hero_id} from Zstd cache ({elapsed_ms}ms)"),
            true,
        );
        return Ok(FastVfxLoadResult {
            hero_id,
            cache_scope: scope,
            params,
            asset_key_map,
            active_asset_keys: active_keys,
            cached: true,
            pruned_count: 0,
            elapsed_ms,
            error: None,
        });
    }

    let worker_exe = worker::resolve_worker_path(&app);
    let tmp_dir = tempfile::Builder::new()
        .prefix(&format!("rvfxe_hero_{hero_id}_"))
        .tempdir()
        .map_err(|e| format!("Failed creating temp staging dir: {e}"))?;
    let work_dir = tmp_dir.path().to_path_buf();

    let has_cached_blobs = !should_force && cache_store::count_cached_assets(&db_path) > 0;
    let extracted_from_game = !has_cached_blobs;

    if has_cached_blobs {
        send_progress(
            &on_progress,
            "materialize",
            0,
            2,
            format!("Restoring Hero {hero_id} assets from Zstd cache..."),
            false,
        );
        cache_store::materialize_assets(&db_path, &work_dir, None)?;
    } else {
        let paks = paks_path
            .ok_or_else(|| "Game Paks path not set. Please set it in Settings.".to_string())?;
        send_progress(
            &on_progress,
            "extract",
            0,
            2,
            format!(
                "Extracting {} for Hero {hero_id}...",
                if is_ko { "KO prompts" } else { "all hero VFX" }
            ),
            false,
        );
        telemetry::log_info(format!(
            "[Hero {hero_id}] Extracting {} via warm cached worker...",
            if is_ko { "KO prompts" } else { "all hero VFX (Combat + Lobby + MVP + Emote)" }
        ));

        let filter_pattern = if is_ko {
            format!("Marvel/UI/Blueprints/Battle/Custom/{hero_id}")
        } else {
            format!("VFX/Materials/Characters/{hero_id}/")
        };

        // Extract 100% of hero VFX materials (matching v3.6.0 full asset coverage so Lobby,
        // MVP, Emote, Hero Select, and all skin combat materials are all included in exported mods).
        let req = if worker::is_sota_worker(&worker_exe) {
            serde_json::json!({
                "action": "extract_iostore_cached",
                "game_paks": paks,
                "output_path": work_dir.to_string_lossy(),
                "filter_patterns": [filter_pattern],
            })
        } else {
            serde_json::json!({
                "action": "extract_iostore_legacy",
                "game_paks": paks,
                "output_path": work_dir.to_string_lossy(),
                "filter_patterns": [filter_pattern],
            })
        };

        let mut guard = state.worker.lock().await;
        let resp = worker::send_request_with_retry(&mut guard, &worker_exe, &req).await?;
        drop(guard);

        if !resp.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
            let msg = resp
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("IoStore extraction failed");
            return Err(format!("Hero {hero_id} extraction failed: {msg}"));
        }
    }

    let uasset_files = find_files_recursive(&work_dir, ".uasset");
    if uasset_files.is_empty() {
        return Err(format!("No VFX assets found for Hero {hero_id}"));
    }

    send_progress(
        &on_progress,
        "parse",
        1,
        2,
        format!("Scanning {} binary assets for color parameters...", uasset_files.len()),
        false,
    );

    let file_paths: Vec<String> = uasset_files
        .iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect();

    let extract_req = serde_json::json!({
        "action": "extract_vfx_params",
        "file_paths": file_paths,
        "base_path": work_dir.to_string_lossy(),
        "usmap_path": usmap_path,
        "filter_dictionary": filter_dict,
    });

    let mut guard = state.worker.lock().await;
    let resp = worker::send_request_with_retry(&mut guard, &worker_exe, &extract_req).await?;
    drop(guard);

    if !resp.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        let msg = resp
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("Parameter extraction failed");
        return Err(format!("Hero {hero_id} parameter scan failed: {msg}"));
    }

    let data = resp
        .get("data")
        .ok_or_else(|| "Missing data payload from extract_vfx_params".to_string())?;
    let params_val = data
        .get("params")
        .ok_or_else(|| "Missing params array from extract_vfx_params".to_string())?;
    let mut params: Vec<ExtractedColorParam> =
        serde_json::from_value(params_val.clone()).map_err(|e| format!("Param decode error: {e}"))?;
    let asset_key_map = rewrite_hero_params_and_map(&mut params, &hero_id);

    let active_paths: Vec<PathBuf> = data
        .get("active_files")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(PathBuf::from))
                .collect()
        })
        .unwrap_or_else(|| uasset_files.clone());

    let pruned_count = uasset_files.len().saturating_sub(active_paths.len());

    // Store ONLY active .uasset/.uexp blobs Zstd-compressed in SQLite (zero loose files left on disk!)
    if extracted_from_game {
        let store_db = db_path.clone();
        let store_root = work_dir.clone();
        let keep_paths = active_paths.clone();
        let (stored_cnt, raw_bytes) = tokio::task::spawn_blocking(move || {
            cache_store::store_extracted_dir(&store_db, &store_root, Some(&keep_paths))
        })
        .await
        .map_err(|e| e.to_string())??;

        let db_len = fs::metadata(&db_path).map(|m| m.len()).unwrap_or(0);
        telemetry::log_info(format!(
            "[Hero {hero_id}] Stored {stored_cnt} active assets in Zstd SQLite ({:.2} MB raw -> {:.2} MB compressed, {pruned_count} empty pruned)",
            raw_bytes as f64 / (1024.0 * 1024.0),
            db_len as f64 / (1024.0 * 1024.0)
        ));
    }

    // Cache serialized (params, asset_key_map) in SQLite for instant subsequent loads
    if let Ok(params_bytes) = serde_json::to_vec(&(&params, &asset_key_map)) {
        let _ = cache_store::store_parsed_params(
            &db_path,
            &params_cache_key,
            &params_bytes,
            params.len(),
            active_paths.len(),
        );
    }
    let _ = cache_store::set_meta(&db_path, "extract_version", HERO_EXTRACT_SCHEMA_VERSION);

    let active_asset_keys = cache_store::list_cached_asset_keys(&db_path).unwrap_or_default();
    let elapsed_ms = t0.elapsed().as_millis() as u64;

    telemetry::log_info(format!(
        "[Hero {hero_id}] Ready: {} color params across {} active assets in {elapsed_ms}ms (0 loose JSONs written)",
        params.len(),
        active_asset_keys.len()
    ));
    send_progress(
        &on_progress,
        "done",
        2,
        2,
        format!("Hero {hero_id} loaded ({} params, {elapsed_ms}ms)", params.len()),
        true,
    );

    Ok(FastVfxLoadResult {
        hero_id,
        cache_scope: scope,
        params,
        asset_key_map,
        active_asset_keys,
        cached: false,
        pruned_count,
        elapsed_ms,
        error: None,
    })
}

#[tauri::command]
pub async fn extract_manual_vfx_fast(
    app: AppHandle,
    state: State<'_, AppState>,
    asset_paths: Vec<String>,
    on_progress: Channel<FastProgressEvent>,
) -> Result<FastVfxLoadResult, String> {
    let t0 = Instant::now();
    if asset_paths.is_empty() {
        return Err("No assets queued for extraction.".to_string());
    }

    let (paks_path, usmap_path, filter_dict) = {
        let settings = state.settings.lock().map_err(|e| e.to_string())?;
        (
            settings.paks_path.clone(),
            settings.usmap_path.clone(),
            settings.filter_dictionary.clone(),
        )
    };
    let paks = paks_path
        .ok_or_else(|| "Game Paks path not set. Please set it in Settings.".to_string())?;
    let worker_exe = worker::resolve_worker_path(&app);

    let tmp_dir = tempfile::Builder::new()
        .prefix("rvfxe_manual_")
        .tempdir()
        .map_err(|e| format!("Failed creating manual temp dir: {e}"))?;
    let work_dir = tmp_dir.path().to_path_buf();

    send_progress(
        &on_progress,
        "extract",
        0,
        asset_paths.len(),
        format!("Extracting {} queued assets via warm IoStore worker...", asset_paths.len()),
        false,
    );
    telemetry::log_info(format!(
        "[Manual Extraction] Extracting {} queued assets (zero loose JSON mode)...",
        asset_paths.len()
    ));

    let filter_patterns: Vec<String> = asset_paths
        .iter()
        .map(|p| crate::package_filter_for(p))
        .collect();

    let extract_req = serde_json::json!({
        "action": if worker::is_sota_worker(&worker_exe) { "extract_iostore_cached" } else { "extract_iostore_legacy" },
        "game_paks": paks,
        "output_path": work_dir.to_string_lossy(),
        "filter_patterns": filter_patterns,
    });

    let mut guard = state.worker.lock().await;
    let resp = worker::send_request_with_retry(&mut guard, &worker_exe, &extract_req).await?;
    drop(guard);

    if !resp.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        let msg = resp
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("Manual extraction failed");
        return Err(msg.to_string());
    }

    let uasset_files = find_files_recursive(&work_dir, ".uasset");
    if uasset_files.is_empty() {
        return Err("No assets could be extracted from game containers.".to_string());
    }

    // Chunk binary parameter extraction so even 70,000+ queued assets stay within bounded memory
    let mut all_params: Vec<ExtractedColorParam> = Vec::new();
    let mut active_paths: Vec<PathBuf> = Vec::new();
    let total_files = uasset_files.len();

    for (chunk_idx, chunk) in uasset_files.chunks(MANUAL_EXTRACT_PARAM_CHUNK).enumerate() {
        let done_so_far = chunk_idx * MANUAL_EXTRACT_PARAM_CHUNK;
        send_progress(
            &on_progress,
            "parse",
            done_so_far,
            total_files,
            format!(
                "Scanning binary assets {}/{} ({} params found)...",
                done_so_far + chunk.len(),
                total_files,
                all_params.len()
            ),
            false,
        );

        let paths_str: Vec<String> = chunk
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect();

        let req = serde_json::json!({
            "action": "extract_vfx_params",
            "file_paths": paths_str,
            "base_path": work_dir.to_string_lossy(),
            "usmap_path": usmap_path,
            "filter_dictionary": filter_dict,
        });

        let mut guard = state.worker.lock().await;
        let p_resp = worker::send_request_with_retry(&mut guard, &worker_exe, &req).await?;
        drop(guard);

        if let Some(data) = p_resp.get("data") {
            if let Some(params_val) = data.get("params")
                && let Ok(mut chunk_params) =
                    serde_json::from_value::<Vec<ExtractedColorParam>>(params_val.clone())
            {
                all_params.append(&mut chunk_params);
            }
            if let Some(af) = data.get("active_files").and_then(|v| v.as_array()) {
                for item in af {
                    if let Some(s) = item.as_str() {
                        active_paths.push(PathBuf::from(s));
                    }
                }
            }
        }
    }

    let pruned_count = total_files.saturating_sub(active_paths.len());
    let manual_db = cache_store::manual_db_path();
    let _ = cache_store::unlink_db(&manual_db);

    let db_clone = manual_db.clone();
    let root_clone = work_dir.clone();
    let keep_clone = active_paths.clone();
    tokio::task::spawn_blocking(move || {
        cache_store::store_extracted_dir(&db_clone, &root_clone, Some(&keep_clone))
    })
    .await
    .map_err(|e| e.to_string())??;

    let active_asset_keys = cache_store::list_cached_asset_keys(&manual_db).unwrap_or_default();
    let elapsed_ms = t0.elapsed().as_millis() as u64;
    let missing = asset_paths.len().saturating_sub(total_files);

    telemetry::log_info(format!(
        "[Manual Extraction] Complete: {} params across {} active assets ({pruned_count} empty pruned) in {elapsed_ms}ms",
        all_params.len(),
        active_asset_keys.len()
    ));
    send_progress(
        &on_progress,
        "done",
        total_files,
        total_files,
        format!("Manual extraction ready ({} params)", all_params.len()),
        true,
    );

    let asset_key_map: HashMap<String, String> = all_params
        .iter()
        .map(|p| (p.relative_path.clone(), cache_store::normalize_asset_key(&p.relative_path)))
        .collect();

    Ok(FastVfxLoadResult {
        hero_id: "manual".to_string(),
        cache_scope: "manual".to_string(),
        params: all_params,
        asset_key_map,
        active_asset_keys,
        cached: false,
        pruned_count,
        elapsed_ms,
        error: if missing > 0 {
            Some(format!(
                "{missing} of {} queued assets were not found in game containers.",
                asset_paths.len()
            ))
        } else {
            None
        },
    })
}

#[tauri::command]
pub async fn extract_disk_uassets_fast(
    app: AppHandle,
    state: State<'_, AppState>,
    uasset_paths: Vec<String>,
    base_path: String,
    on_progress: Channel<FastProgressEvent>,
) -> Result<FastVfxLoadResult, String> {
    let t0 = Instant::now();
    if uasset_paths.is_empty() {
        return Err("No .uasset files provided.".to_string());
    }

    let (usmap_path, filter_dict) = {
        let settings = state.settings.lock().map_err(|e| e.to_string())?;
        (settings.usmap_path.clone(), settings.filter_dictionary.clone())
    };
    let worker_exe = worker::resolve_worker_path(&app);

    send_progress(
        &on_progress,
        "parse",
        0,
        uasset_paths.len(),
        format!("Scanning {} local .uasset files...", uasset_paths.len()),
        false,
    );

    let req = serde_json::json!({
        "action": "extract_vfx_params",
        "file_paths": uasset_paths,
        "base_path": base_path,
        "usmap_path": usmap_path,
        "filter_dictionary": filter_dict,
    });

    let mut guard = state.worker.lock().await;
    let resp = worker::send_request_with_retry(&mut guard, &worker_exe, &req).await?;
    drop(guard);

    if !resp.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        let msg = resp
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("Local uasset scan failed");
        return Err(msg.to_string());
    }

    let data = resp
        .get("data")
        .ok_or_else(|| "Missing data from extract_vfx_params".to_string())?;
    let params: Vec<ExtractedColorParam> = data
        .get("params")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|e| e.to_string())?
        .unwrap_or_default();

    let active_asset_keys: Vec<String> = data
        .get("active_files")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();

    let elapsed_ms = t0.elapsed().as_millis() as u64;
    send_progress(
        &on_progress,
        "done",
        uasset_paths.len(),
        uasset_paths.len(),
        format!("Loaded {} params in {elapsed_ms}ms", params.len()),
        true,
    );

    let asset_key_map: HashMap<String, String> = params
        .iter()
        .map(|p| (p.relative_path.clone(), cache_store::normalize_asset_key(&p.relative_path)))
        .collect();

    Ok(FastVfxLoadResult {
        hero_id: String::new(),
        cache_scope: "disk".to_string(),
        params,
        asset_key_map,
        active_asset_keys,
        cached: false,
        pruned_count: 0,
        elapsed_ms,
        error: None,
    })
}

#[tauri::command]
pub async fn package_vfx_mod_fast(
    app: AppHandle,
    state: State<'_, AppState>,
    options: FastModPackageOptions,
    on_progress: Channel<FastProgressEvent>,
) -> Result<ModPackageResult, String> {
    let t0 = Instant::now();
    let mod_name = options
        .mod_name
        .trim()
        .replace(|c: char| !c.is_alphanumeric() && c != '_' && c != '-', "_");
    let output_dir_path = PathBuf::from(&options.output_dir);
    fs::create_dir_all(&output_dir_path).map_err(|e| e.to_string())?;

    if options.assets.is_empty() {
        return Err("No assets provided for packaging.".to_string());
    }

    let usmap_path = {
        let settings = state.settings.lock().map_err(|e| e.to_string())?;
        settings.usmap_path.clone()
    };
    let worker_exe = worker::resolve_worker_path(&app);

    let tmp_stage = tempfile::Builder::new()
        .prefix(&format!("rvfxe_pkg_{mod_name}_"))
        .tempdir()
        .map_err(|e| format!("Failed creating packaging tempdir: {e}"))?;
    let source_dir = tmp_stage.path().join("src");
    let patched_dir = tmp_stage.path().join("patched");
    fs::create_dir_all(&source_dir).map_err(|e| e.to_string())?;
    fs::create_dir_all(&patched_dir).map_err(|e| e.to_string())?;

    // Step 1: Materialize source .uasset/.uexp files from scoped Zstd SQLite DB (if not loose disk files)
    let mut materialized_map: HashMap<String, PathBuf> = HashMap::new();
    if let Some(db_path) = scope_to_db_path(&options.cache_scope)
        && db_path.exists()
    {
        send_progress(
            &on_progress,
            "materialize",
            0,
            options.assets.len(),
            format!("Decompressing {} source assets for {mod_name}...", options.assets.len()),
            false,
        );
        let keys: Vec<String> = options
            .assets
            .iter()
            .map(|a| {
                cache_store::normalize_asset_key(
                    a.cache_key.as_deref().unwrap_or(&a.relative_path),
                )
            })
            .collect();
        let db_clone = db_path.clone();
        let src_clone = source_dir.clone();
        let mat_list = tokio::task::spawn_blocking(move || {
            cache_store::materialize_assets(&db_clone, &src_clone, Some(&keys))
        })
        .await
        .map_err(|e| e.to_string())??;

        for (k, p) in mat_list {
            materialized_map.insert(k.to_ascii_lowercase(), p);
        }
    }

    // Step 2: Build surgical patch jobs
    let json_dump_dir = if options.export_json_dumps {
        Some(output_dir_path.join(&mod_name).join("JSON"))
    } else {
        None
    };

    let mut patch_jobs: Vec<AssetPatchJob> = Vec::with_capacity(options.assets.len());
    for asset in &options.assets {
        let lookup_raw = asset.cache_key.as_deref().unwrap_or(&asset.relative_path);
        let norm_key = cache_store::normalize_asset_key(lookup_raw);
        let source_path = materialized_map
            .get(&norm_key.to_ascii_lowercase())
            .cloned()
            .or_else(|| asset.source_uasset.as_ref().map(PathBuf::from));

        let Some(src_uasset) = source_path.filter(|p| p.exists()) else {
            continue;
        };

        let out_rel = compute_pak_ready_rel_path(&norm_key, &mod_name, options.pak_ready);
        let out_uasset = patched_dir.join(&out_rel);
        let dump_json_path = json_dump_dir.as_ref().map(|dir| {
            dir.join(&out_rel)
                .with_extension("json")
                .to_string_lossy()
                .to_string()
        });

        patch_jobs.push(AssetPatchJob {
            source_uasset: src_uasset.to_string_lossy().to_string(),
            output_uasset: out_uasset.to_string_lossy().to_string(),
            dump_json_path,
            edits: asset.edits.clone(),
        });
    }

    if patch_jobs.is_empty() {
        return Err(format!("No valid source .uasset files found for {mod_name}"));
    }

    send_progress(
        &on_progress,
        "patch",
        1,
        3,
        format!("Surgically patching {} binary assets for {mod_name}...", patch_jobs.len()),
        false,
    );

    let patch_req = serde_json::json!({
        "action": "patch_vfx_assets",
        "usmap_path": usmap_path,
        "jobs": patch_jobs,
    });

    let mut guard = state.worker.lock().await;
    let patch_resp = worker::send_request_with_retry(&mut guard, &worker_exe, &patch_req).await?;
    drop(guard);

    if !patch_resp
        .get("success")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        let msg = patch_resp
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("Surgical asset patching failed");
        return Err(format!("Patching {mod_name} failed: {msg}"));
    }

    let uasset_files = find_files_recursive(&patched_dir, ".uasset");
    if uasset_files.is_empty() {
        return Err("Surgical patcher produced 0 .uasset files".to_string());
    }

    let mut result = ModPackageResult {
        success: true,
        mod_name: mod_name.clone(),
        utoc_path: None,
        ucas_path: None,
        pak_path: None,
        zip_path: None,
        raw_dir: None,
        message: None,
    };

    if options.target_format == "raw_uassets" {
        let target_raw = output_dir_path.join(&mod_name);
        fs::create_dir_all(&target_raw).map_err(|e| e.to_string())?;
        for uasset in &uasset_files {
            if let Ok(rel) = uasset.strip_prefix(&patched_dir) {
                let dest = target_raw.join(rel);
                if let Some(parent) = dest.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let _ = fs::copy(uasset, &dest);
                let uexp = uasset.with_extension("uexp");
                if uexp.exists() {
                    let _ = fs::copy(&uexp, dest.with_extension("uexp"));
                }
            }
        }
        result.raw_dir = Some(target_raw.to_string_lossy().to_string());
        result.message = Some(format!(
            "Exported {} raw uassets to {} in {}ms",
            uasset_files.len(),
            target_raw.display(),
            t0.elapsed().as_millis()
        ));
    } else {
        let package_base_name = if mod_name.ends_with("_9999999_P") || mod_name.ends_with("_P") {
            mod_name.clone()
        } else {
            format!("{mod_name}_9999999_P")
        };
        let output_base = output_dir_path.join(&package_base_name);

        send_progress(
            &on_progress,
            "pack",
            2,
            3,
            format!("Packaging IoStore container for {mod_name}..."),
            false,
        );

        let pack_req = serde_json::json!({
            "action": "create_mod_iostore",
            "output_path": output_base.to_string_lossy(),
            "input_dir": patched_dir.to_string_lossy(),
            "compress": options.compress,
            "parallel": true,
        });

        let mut guard = state.worker.lock().await;
        let pack_resp = worker::send_request_with_retry(&mut guard, &worker_exe, &pack_req).await?;
        drop(guard);

        if !pack_resp
            .get("success")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            let msg = pack_resp
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("IoStore packaging failed");
            return Err(format!("IoStore packaging for {mod_name} failed: {msg}"));
        }

        let utoc_file = output_base.with_extension("utoc");
        let ucas_file = output_base.with_extension("ucas");
        let pak_file = output_base.with_extension("pak");

        if utoc_file.exists() {
            result.utoc_path = Some(utoc_file.to_string_lossy().to_string());
        }
        if ucas_file.exists() {
            result.ucas_path = Some(ucas_file.to_string_lossy().to_string());
        }
        if pak_file.exists() {
            result.pak_path = Some(pak_file.to_string_lossy().to_string());
        }

        // Solo mod zip archive contains ONLY .utoc/.ucas/.pak (NEVER .rvfxp!)
        if options.create_zip && options.bundle_name.is_none() {
            let zip_path = output_dir_path.join(format!("{mod_name}.zip"));
            let mut zip_entries: Vec<(PathBuf, String)> = Vec::new();
            for f in [&utoc_file, &ucas_file, &pak_file] {
                if f.exists() {
                    let name = f.file_name().unwrap_or_default().to_string_lossy().to_string();
                    zip_entries.push((f.clone(), name));
                }
            }
            if !zip_entries.is_empty() && create_zip_archive(&zip_path, &zip_entries).is_ok() {
                result.zip_path = Some(zip_path.to_string_lossy().to_string());
            }
        }

        let elapsed_ms = t0.elapsed().as_millis();
        telemetry::log_info(format!(
            "[Mod Packaging] Packaged '{mod_name}' ({} binary assets, zero Double-JSON) in {elapsed_ms}ms",
            uasset_files.len()
        ));
        result.message = Some(format!(
            "Packaged {mod_name} into IoStore mod (.utoc/.ucas/.pak) in {elapsed_ms}ms"
        ));
    }

    send_progress(
        &on_progress,
        "done",
        3,
        3,
        format!("Finished packaging {mod_name}"),
        true,
    );
    Ok(result)
}

#[tauri::command]
pub fn save_workspace_wal(snapshot_json: String) -> Result<(), String> {
    cache_store::save_workspace_snapshot(snapshot_json.as_bytes())
}

#[tauri::command]
pub fn load_workspace_wal() -> Result<Option<String>, String> {
    match cache_store::load_workspace_snapshot()? {
        Some(bytes) => String::from_utf8(bytes)
            .map(Some)
            .map_err(|e| format!("Invalid UTF-8 in WAL snapshot: {e}")),
        None => Ok(None),
    }
}

#[tauri::command]
pub fn clear_workspace_wal() -> Result<(), String> {
    cache_store::clear_workspace_snapshot()
}
