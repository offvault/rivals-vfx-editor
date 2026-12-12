//! Scoped Zstd-compressed SQLite Cache Store (`rusqlite` + `WAL` + `INCREMENTAL` auto-vacuum)
//!
//! Replaces 200k+ loose `.uasset`/`.uexp`/`.json` files on NTFS with compact per-scope
//! SQLite databases under `%TEMP%/rvfxe-cache-v2/`:
//! - `heroes/vfx_<heroId>.db` & `heroes/ko_<heroId>.db`
//! - `manual/manual.db`
//! - `workspace_wal.db` (lightweight crash-recovery edit journal)
//!
//! Partial cache clears unlink scoped DB files in < 5 ms (never blocking full-DB `VACUUM`).

use rayon::prelude::*;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use walkdir::WalkDir;

const ZSTD_LEVEL: i32 = 3;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ScopeCacheStats {
    pub file_count: usize,
    pub total_size_bytes: u64,
    pub uncompressed_bytes: u64,
    pub db_count: usize,
}

#[derive(Debug, Clone)]
pub struct CachedAssetInput {
    pub rel_path: String,
    pub uasset_path: PathBuf,
    pub uexp_path: Option<PathBuf>,
    pub ubulk_path: Option<PathBuf>,
}

struct CompressedAssetRow {
    rel_path: String,
    uasset_zstd: Vec<u8>,
    uexp_zstd: Option<Vec<u8>>,
    ubulk_zstd: Option<Vec<u8>>,
    uncompressed_bytes: i64,
}

pub fn cache_v2_root() -> PathBuf {
    std::env::temp_dir().join("rvfxe-cache-v2")
}

pub fn hero_db_path(hero_id: &str, ko_mode: bool) -> PathBuf {
    let prefix = if ko_mode { "ko" } else { "vfx" };
    let clean: String = hero_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    cache_v2_root()
        .join("heroes")
        .join(format!("{prefix}_{clean}.db"))
}

pub fn manual_db_path() -> PathBuf {
    cache_v2_root().join("manual").join("manual.db")
}

pub fn workspace_wal_db_path() -> PathBuf {
    cache_v2_root().join("workspace_wal.db")
}

fn open_scoped_db(db_path: &Path) -> Result<Connection, String> {
    if let Some(parent) = db_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed creating cache dir: {e}"))?;
    }
    let conn = Connection::open(db_path)
        .map_err(|e| format!("Failed opening cache DB {:?}: {e}", db_path))?;
    conn.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA auto_vacuum = INCREMENTAL;
        PRAGMA temp_store = MEMORY;
        CREATE TABLE IF NOT EXISTS assets (
            rel_path TEXT PRIMARY KEY,
            uasset_zstd BLOB NOT NULL,
            uexp_zstd BLOB,
            ubulk_zstd BLOB,
            uncompressed_bytes INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS params_cache (
            cache_key TEXT PRIMARY KEY,
            params_zstd BLOB NOT NULL,
            param_count INTEGER NOT NULL,
            active_files INTEGER NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        ",
    )
    .map_err(|e| format!("Failed initializing cache schema: {e}"))?;
    Ok(conn)
}

fn zstd_compress(data: &[u8]) -> Result<Vec<u8>, String> {
    zstd::bulk::compress(data, ZSTD_LEVEL).map_err(|e| format!("zstd compress error: {e}"))
}

fn zstd_decompress(data: &[u8]) -> Result<Vec<u8>, String> {
    zstd::stream::decode_all(data).map_err(|e| format!("zstd decompress error: {e}"))
}

pub fn hash_key(parts: &[&str]) -> String {
    let mut hasher = Sha256::new();
    for p in parts {
        hasher.update(p.as_bytes());
        hasher.update(b"\x1f");
    }
    hex::encode(hasher.finalize())
}

pub fn file_signature(path: Option<&str>) -> String {
    let Some(p) = path.filter(|s| !s.is_empty()) else {
        return "none".to_string();
    };
    match fs::metadata(p) {
        Ok(meta) => {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            format!("{p}:{}:{mtime}", meta.len())
        }
        Err(_) => format!("{p}:missing"),
    }
}

pub fn get_meta(db_path: &Path, key: &str) -> Result<Option<String>, String> {
    if !db_path.exists() {
        return Ok(None);
    }
    let conn = open_scoped_db(db_path)?;
    let mut stmt = conn
        .prepare("SELECT value FROM meta WHERE key = ?1")
        .map_err(|e| e.to_string())?;
    let mut rows = stmt.query(params![key]).map_err(|e| e.to_string())?;
    if let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let val: String = row.get(0).map_err(|e| e.to_string())?;
        Ok(Some(val))
    } else {
        Ok(None)
    }
}

pub fn set_meta(db_path: &Path, key: &str, value: &str) -> Result<(), String> {
    let conn = open_scoped_db(db_path)?;
    conn.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES (?1, ?2)",
        params![key, value],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Normalize a relative path to lowercase forward-slash `.uasset` key for reliable lookup.
pub fn normalize_asset_key(rel: &str) -> String {
    let s = rel.replace('\\', "/").trim_start_matches('/').to_string();
    if let Some(stem) = s.strip_suffix(".json") {
        format!("{stem}.uasset")
    } else if let Some(stem) = s.strip_suffix(".JSON") {
        format!("{stem}.uasset")
    } else {
        s
    }
}

/// Compress and ingest an extracted directory of `.uasset`/`.uexp`/`.ubulk` files in parallel.
/// If `only_rel_paths` is `Some`, only assets in that keep-set are persisted (pruning empty files).
pub fn store_extracted_dir(
    db_path: &Path,
    extract_dir: &Path,
    only_uasset_paths: Option<&[PathBuf]>,
) -> Result<(usize, u64), String> {
    let mut inputs: Vec<CachedAssetInput> = Vec::new();

    if let Some(keep_list) = only_uasset_paths {
        for uasset_path in keep_list {
            if !uasset_path.exists() {
                continue;
            }
            let rel = uasset_path
                .strip_prefix(extract_dir)
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|_| {
                    uasset_path
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .to_string()
                });
            let uexp = uasset_path.with_extension("uexp");
            let ubulk = uasset_path.with_extension("ubulk");
            inputs.push(CachedAssetInput {
                rel_path: normalize_asset_key(&rel),
                uasset_path: uasset_path.clone(),
                uexp_path: uexp.exists().then_some(uexp),
                ubulk_path: ubulk.exists().then_some(ubulk),
            });
        }
    } else {
        for entry in WalkDir::new(extract_dir).into_iter().flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            if !p
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("uasset"))
            {
                continue;
            }
            let rel = p
                .strip_prefix(extract_dir)
                .map(|r| r.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default();
            let uexp = p.with_extension("uexp");
            let ubulk = p.with_extension("ubulk");
            inputs.push(CachedAssetInput {
                rel_path: normalize_asset_key(&rel),
                uasset_path: p.to_path_buf(),
                uexp_path: uexp.exists().then_some(uexp),
                ubulk_path: ubulk.exists().then_some(ubulk),
            });
        }
    }

    // Parallel Zstd compression across CPU cores
    let rows: Vec<CompressedAssetRow> = inputs
        .par_iter()
        .filter_map(|item| {
            let raw_uasset = fs::read(&item.uasset_path).ok()?;
            let mut total = raw_uasset.len() as i64;
            let uasset_zstd = zstd_compress(&raw_uasset).ok()?;

            let uexp_zstd = match &item.uexp_path {
                Some(p) => {
                    let b = fs::read(p).ok()?;
                    total += b.len() as i64;
                    Some(zstd_compress(&b).ok()?)
                }
                None => None,
            };
            let ubulk_zstd = match &item.ubulk_path {
                Some(p) => {
                    let b = fs::read(p).ok()?;
                    total += b.len() as i64;
                    Some(zstd_compress(&b).ok()?)
                }
                None => None,
            };

            Some(CompressedAssetRow {
                rel_path: item.rel_path.clone(),
                uasset_zstd,
                uexp_zstd,
                ubulk_zstd,
                uncompressed_bytes: total,
            })
        })
        .collect();

    let mut conn = open_scoped_db(db_path)?;
    let tx = conn
        .transaction()
        .map_err(|e| format!("SQLite tx start error: {e}"))?;

    let mut total_uncompressed = 0u64;
    {
        let mut stmt = tx
            .prepare(
                "INSERT OR REPLACE INTO assets (rel_path, uasset_zstd, uexp_zstd, ubulk_zstd, uncompressed_bytes)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )
            .map_err(|e| format!("SQLite prepare error: {e}"))?;

        for row in &rows {
            total_uncompressed += row.uncompressed_bytes as u64;
            stmt.execute(params![
                row.rel_path,
                row.uasset_zstd,
                row.uexp_zstd,
                row.ubulk_zstd,
                row.uncompressed_bytes
            ])
            .map_err(|e| format!("SQLite insert error: {e}"))?;
        }
    }

    tx.commit()
        .map_err(|e| format!("SQLite tx commit error: {e}"))?;

    Ok((rows.len(), total_uncompressed))
}

/// Store Zstd-compressed serialized ColorParam JSON bytes for instant subsequent hero reloads.
pub fn store_parsed_params(
    db_path: &Path,
    cache_key: &str,
    params_json_bytes: &[u8],
    param_count: usize,
    active_files: usize,
) -> Result<(), String> {
    let compressed = zstd_compress(params_json_bytes)?;
    let now = chrono::Utc::now().timestamp();
    let conn = open_scoped_db(db_path)?;
    conn.execute(
        "INSERT OR REPLACE INTO params_cache (cache_key, params_zstd, param_count, active_files, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            cache_key,
            compressed,
            param_count as i64,
            active_files as i64,
            now
        ],
    )
    .map_err(|e| format!("Failed caching parsed params: {e}"))?;
    Ok(())
}

/// Load cached parsed ColorParam JSON bytes if present for the exact `(usmap, filter)` key.
pub fn load_parsed_params(db_path: &Path, cache_key: &str) -> Result<Option<Vec<u8>>, String> {
    if !db_path.exists() {
        return Ok(None);
    }
    let conn = open_scoped_db(db_path)?;
    let blob: Option<Vec<u8>> = conn
        .query_row(
            "SELECT params_zstd FROM params_cache WHERE cache_key = ?1",
            params![cache_key],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("Failed reading params_cache: {e}"))?;

    match blob {
        Some(compressed) => Ok(Some(zstd_decompress(&compressed)?)),
        None => Ok(None),
    }
}

pub fn count_cached_assets(db_path: &Path) -> usize {
    if !db_path.exists() {
        return 0;
    }
    let Ok(conn) = open_scoped_db(db_path) else {
        return 0;
    };
    conn.query_row("SELECT COUNT(*) FROM assets", [], |row| row.get::<_, i64>(0))
        .map(|c| c.max(0) as usize)
        .unwrap_or(0)
}

pub fn list_cached_asset_keys(db_path: &Path) -> Result<Vec<String>, String> {
    if !db_path.exists() {
        return Ok(vec![]);
    }
    let conn = open_scoped_db(db_path)?;
    let mut stmt = conn
        .prepare("SELECT rel_path FROM assets ORDER BY rel_path")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for r in rows.flatten() {
        out.push(r);
    }
    Ok(out)
}

/// Materialize requested (or all, when `rel_paths` is `None`) cached assets into `dest_dir` in parallel.
/// Returns pairs of `(normalized_rel_path, materialized_uasset_path)`.
pub fn materialize_assets(
    db_path: &Path,
    dest_dir: &Path,
    rel_paths: Option<&[String]>,
) -> Result<Vec<(String, PathBuf)>, String> {
    if !db_path.exists() {
        return Err(format!("Cache DB does not exist: {:?}", db_path));
    }
    fs::create_dir_all(dest_dir).map_err(|e| e.to_string())?;

    let conn = open_scoped_db(db_path)?;
    type RawCachedRow = (String, Vec<u8>, Option<Vec<u8>>, Option<Vec<u8>>);
    let mut rows: Vec<RawCachedRow> = Vec::new();

    if let Some(wanted) = rel_paths {
        let mut stmt = conn
            .prepare(
                "SELECT rel_path, uasset_zstd, uexp_zstd, ubulk_zstd FROM assets WHERE rel_path = ?1",
            )
            .map_err(|e| e.to_string())?;
        for raw_key in wanted {
            let key = normalize_asset_key(raw_key);
            if let Ok(Some(row)) = stmt
                .query_row(params![key], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Vec<u8>>(1)?,
                        r.get::<_, Option<Vec<u8>>>(2)?,
                        r.get::<_, Option<Vec<u8>>>(3)?,
                    ))
                })
                .optional()
            {
                rows.push(row);
            }
        }
    } else {
        let mut stmt = conn
            .prepare("SELECT rel_path, uasset_zstd, uexp_zstd, ubulk_zstd FROM assets")
            .map_err(|e| e.to_string())?;
        let iter = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Vec<u8>>(1)?,
                    r.get::<_, Option<Vec<u8>>>(2)?,
                    r.get::<_, Option<Vec<u8>>>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        for r in iter.flatten() {
            rows.push(r);
        }
    }

    let materialized: Vec<(String, PathBuf)> = rows
        .par_iter()
        .filter_map(|(rel_path, uasset_z, uexp_z, ubulk_z)| {
            let out_uasset = dest_dir.join(rel_path);
            if let Some(parent) = out_uasset.parent() {
                fs::create_dir_all(parent).ok()?;
            }
            let uasset_raw = zstd_decompress(uasset_z).ok()?;
            fs::write(&out_uasset, uasset_raw).ok()?;

            if let Some(uz) = uexp_z {
                let uexp_raw = zstd_decompress(uz).ok()?;
                fs::write(out_uasset.with_extension("uexp"), uexp_raw).ok()?;
            }
            if let Some(bz) = ubulk_z {
                let ubulk_raw = zstd_decompress(bz).ok()?;
                fs::write(out_uasset.with_extension("ubulk"), ubulk_raw).ok()?;
            }

            Some((rel_path.clone(), out_uasset))
        })
        .collect();

    Ok(materialized)
}

/// Delete a single scoped SQLite DB and its `-wal`/`-shm` sidecars in < 5 ms (no VACUUM stall).
pub fn unlink_db(db_path: &Path) -> Result<(), String> {
    for suffix in ["", "-wal", "-shm"] {
        let candidate = if suffix.is_empty() {
            db_path.to_path_buf()
        } else {
            PathBuf::from(format!("{}{suffix}", db_path.to_string_lossy()))
        };
        if candidate.exists() {
            let _ = fs::remove_file(&candidate);
        }
    }
    Ok(())
}

/// Delete every scoped DB under a scope subdirectory (e.g. `heroes/` or `manual/`) in < 10 ms.
pub fn clear_scope_dir(subdir: &str) -> Result<usize, String> {
    let dir = cache_v2_root().join(subdir);
    if !dir.exists() {
        return Ok(0);
    }
    let mut removed = 0usize;
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() && fs::remove_file(&p).is_ok() {
                removed += 1;
            }
        }
    }
    Ok(removed)
}

/// Accurately compute stored asset count and compressed DB byte size for a scope directory.
pub fn scope_stats(subdir: &str) -> ScopeCacheStats {
    let dir = cache_v2_root().join(subdir);
    let mut stats = ScopeCacheStats::default();
    if !dir.exists() {
        return stats;
    }

    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let len = entry.metadata().map(|m| m.len()).unwrap_or(0);
            stats.total_size_bytes += len;

            if p.extension().and_then(|e| e.to_str()) == Some("db") {
                stats.db_count += 1;
                if let Ok(conn) = Connection::open(&p)
                    && let Ok((cnt, uncomp)) = conn.query_row(
                        "SELECT COUNT(*), COALESCE(SUM(uncompressed_bytes), 0) FROM assets",
                        [],
                        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
                    ) {
                        stats.file_count += cnt.max(0) as usize;
                        stats.uncompressed_bytes += uncomp.max(0) as u64;
                    }
            }
        }
    }

    stats
}

// =========================================================================
// WORKSPACE WAL AUTOSAVE (CRASH RECOVERY FOR MULTI-SLOT EDITS)
// =========================================================================

pub fn save_workspace_snapshot(snapshot_json: &[u8]) -> Result<(), String> {
    let db_path = workspace_wal_db_path();
    let conn = open_scoped_db(&db_path)?;
    let compressed = zstd_compress(snapshot_json)?;
    let now = chrono::Utc::now().timestamp();
    conn.execute(
        "INSERT OR REPLACE INTO params_cache (cache_key, params_zstd, param_count, active_files, created_at)
         VALUES ('latest_workspace', ?1, 0, 0, ?2)",
        params![compressed, now],
    )
    .map_err(|e| format!("Failed saving workspace WAL snapshot: {e}"))?;
    Ok(())
}

pub fn load_workspace_snapshot() -> Result<Option<Vec<u8>>, String> {
    load_parsed_params(&workspace_wal_db_path(), "latest_workspace")
}

pub fn clear_workspace_snapshot() -> Result<(), String> {
    unlink_db(&workspace_wal_db_path())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scoped_zstd_cache_roundtrip_and_instant_clear() {
        let tmp = tempfile::Builder::new()
            .prefix("rvfxe_cache_store_test_")
            .tempdir()
            .unwrap();
        let src_dir = tmp.path().join("src");
        let mat_dir = tmp.path().join("mat");
        let db_path = tmp.path().join("hero_test.db");

        let sub = src_dir.join("Marvel/Content/Marvel/VFX/Materials/Characters/1066");
        fs::create_dir_all(&sub).unwrap();
        let uasset_bytes = vec![0xABu8; 64 * 1024];
        let uexp_bytes = vec![0xCDu8; 128 * 1024];
        fs::write(sub.join("MI_Test.uasset"), &uasset_bytes).unwrap();
        fs::write(sub.join("MI_Test.uexp"), &uexp_bytes).unwrap();

        let (count, uncompressed) = store_extracted_dir(&db_path, &src_dir, None).unwrap();
        assert_eq!(count, 1);
        assert_eq!(uncompressed, (uasset_bytes.len() + uexp_bytes.len()) as u64);

        // Verify massive Zstd compression vs uncompressed bytes
        let db_len = fs::metadata(&db_path).unwrap().len();
        assert!(
            db_len < uncompressed / 4,
            "expected high Zstd compression ratio: db={db_len} vs raw={uncompressed}"
        );

        // Verify params_cache roundtrip
        let key = hash_key(&["usmap_v1", "filter_default"]);
        let sample_params = br#"[{"id":"p1","rgba":{"R":1,"G":0,"B":0,"A":1}}]"#;
        store_parsed_params(&db_path, &key, sample_params, 1, 1).unwrap();
        let loaded = load_parsed_params(&db_path, &key).unwrap().unwrap();
        assert_eq!(loaded, sample_params);

        // Verify exact byte materialization
        let restored = materialize_assets(
            &db_path,
            &mat_dir,
            Some(&["Marvel/Content/Marvel/VFX/Materials/Characters/1066/MI_Test.json".to_string()]),
        )
        .unwrap();
        assert_eq!(restored.len(), 1);
        assert_eq!(fs::read(&restored[0].1).unwrap(), uasset_bytes);
        assert_eq!(
            fs::read(restored[0].1.with_extension("uexp")).unwrap(),
            uexp_bytes
        );

        // Verify instant unlink clear
        let t0 = std::time::Instant::now();
        unlink_db(&db_path).unwrap();
        assert!(!db_path.exists());
        assert!(t0.elapsed().as_millis() < 200);
    }
}
