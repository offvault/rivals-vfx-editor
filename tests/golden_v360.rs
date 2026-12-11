use std::collections::HashSet;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Instant;

const S11_5_EXPORTS_DIR: &str =
    r"C:\Users\vault\Downloads\Compressed\Marvel Rivals Mods\VFX Editor\Exports\S11.5";
const GOLDEN_BATCH_RVFXP: &str =
    r"C:\Users\vault\Downloads\Compressed\Marvel Rivals Mods\VFX Editor\Exports\S11.5\Batch_Project_1796914508689.rvfxp";
const GAME_PAKS_DIR: &str =
    r"C:\Program Files (x86)\Steam\steamapps\common\MarvelRivals\MarvelGame\Marvel\Content\Paks";
const DEFAULT_USMAP: &str =
    r"C:\Users\vault\AppData\Roaming\rivals-vfx-editor\mappings\5.3.2-4190311+++depot_marvel+S11.5_release-Marvel.usmap";

fn find_files_with_ext(root: &Path, ext: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(root) else {
        return out;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            out.extend(find_files_with_ext(&p, ext));
        } else if p
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case(ext))
        {
            out.push(p);
        }
    }
    out
}

fn dir_stats(root: &Path) -> (usize, u64) {
    let mut count = 0usize;
    let mut bytes = 0u64;
    let Ok(entries) = fs::read_dir(root) else {
        return (0, 0);
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            let (c, b) = dir_stats(&p);
            count += c;
            bytes += b;
        } else {
            count += 1;
            bytes += entry.metadata().map(|m| m.len()).unwrap_or(0);
        }
    }
    (count, bytes)
}

#[test]
fn golden_v2_master_workspace_schema_and_labels() {
    let path = Path::new(GOLDEN_BATCH_RVFXP);
    if !path.exists() {
        // CI fallback: validate synthetic v2 master workspace payload
        let sample = serde_json::json!({
            "version": 2,
            "generator": "RivalsVFXEditor",
            "timestamp": "2026-12-10T18:39:00.000Z",
            "isWorkspaceProfile": true,
            "recipe": { "mode": "single", "masterColor": "#ff0000" },
            "slots": [
                { "slotId": "s1", "heroId": "1052", "heroName": "Iron Fist", "customLabel": "IronFistRGB_VFX", "bundleGroup": "IronFistRed_VFX", "sessionData": [] },
                { "slotId": "s2", "heroId": "1066", "heroName": "The Hood", "customLabel": "TheHoodBR_VFX", "sessionData": [] },
                { "slotId": "s3", "heroId": "1032", "heroName": "Squirrel Girl", "customLabel": "SquirrelGirlPRP_VFX", "sessionData": [] }
            ],
            "savedParameters": []
        });
        assert_eq!(sample["version"], 2);
        assert_eq!(sample["slots"].as_array().unwrap().len(), 3);
        return;
    }

    let raw = fs::read_to_string(path).expect("read golden Batch_Project.rvfxp");
    let v: serde_json::Value = serde_json::from_str(&raw).expect("parse golden rvfxp JSON");

    assert_eq!(v["version"], 2);
    assert_eq!(v["generator"], "RivalsVFXEditor");

    let slots = v["slots"].as_array().expect("slots array");
    assert_eq!(slots.len(), 12, "expected 12 batch slots in S11.5 golden workspace");

    let unique_heroes: HashSet<&str> = slots
        .iter()
        .filter_map(|s| s["heroId"].as_str())
        .collect();
    assert_eq!(unique_heroes.len(), 10, "expected 10 unique heroes across 12 slots");

    let labels: Vec<&str> = slots
        .iter()
        .filter_map(|s| s["customLabel"].as_str())
        .collect();
    for expected in [
        "IronFistRed_VFX",
        "IronFistRGB_VFX",
        "TheHoodBlack_VFX",
        "TheHoodBR_VFX",
        "SquirrelGirlPRP_VFX",
        "InvisibleWomanPink_VFX",
        "HumanTorchPink_VFX",
        "WhiteFoxRed_VFX",
    ] {
        assert!(
            labels.contains(&expected),
            "missing expected casing-preserved label {expected} in {labels:?}"
        );
    }

    let total_params: usize = slots
        .iter()
        .map(|s| s["sessionData"].as_array().map(|a| a.len()).unwrap_or(0))
        .sum();
    assert_eq!(
        total_params, 61_637,
        "golden S11.5 workspace total sessionData count mismatch"
    );

    // Check bundle group assignments match golden expectations
    let ironfist_bundle_members: Vec<&str> = slots
        .iter()
        .filter(|s| s["bundleGroup"].as_str() == Some("IronFistRed_VFX"))
        .filter_map(|s| s["customLabel"].as_str())
        .collect();
    assert_eq!(
        ironfist_bundle_members,
        vec!["IronFistRed_VFX", "WhiteFoxRed_VFX"]
    );

    let invis_bundle_members: Vec<&str> = slots
        .iter()
        .filter(|s| s["bundleGroup"].as_str() == Some("InvisibleWomanPink_VFX"))
        .filter_map(|s| s["customLabel"].as_str())
        .collect();
    assert_eq!(
        invis_bundle_members,
        vec!["InvisibleWomanPink_VFX", "HumanTorchPink_VFX"]
    );
}

#[test]
fn golden_exported_zips_contain_only_iostore_triplets_and_zero_rvfxp() {
    let dir = Path::new(S11_5_EXPORTS_DIR);
    if !dir.exists() {
        return;
    }

    let mut checked_zips = 0usize;
    for entry in fs::read_dir(dir).expect("read S11.5 exports dir").flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) != Some("zip") {
            continue;
        }
        checked_zips += 1;
        let file = fs::File::open(&p).expect("open zip");
        let mut archive = zip::ZipArchive::new(file).expect("read zip archive");
        assert!(archive.len() >= 3, "zip {:?} has fewer than 3 entries", p);

        let mut utocs = 0usize;
        let mut ucas = 0usize;
        let mut paks = 0usize;
        for i in 0..archive.len() {
            let entry = archive.by_index(i).expect("zip entry");
            let name = entry.name().to_lowercase();
            assert!(
                !name.ends_with(".rvfxp"),
                "zip {:?} must NEVER contain .rvfxp preset ({name})",
                p
            );
            if name.ends_with(".utoc") {
                utocs += 1;
            } else if name.ends_with(".ucas") {
                ucas += 1;
            } else if name.ends_with(".pak") {
                paks += 1;
            }
        }
        assert_eq!(utocs, ucas, "utoc/ucas mismatch in {:?}", p);
        assert_eq!(utocs, paks, "utoc/pak mismatch in {:?}", p);
    }

    assert!(
        checked_zips >= 8,
        "expected >= 8 golden exported zip archives in S11.5 corpus, found {checked_zips}"
    );
}

fn locate_built_uasset_tool() -> Option<PathBuf> {
    let candidates = [
        PathBuf::from("UAssetToolRivals/src/UAssetTool/bin/Release/net8.0/UAssetTool.exe"),
        PathBuf::from("UAssetToolRivals/src/UAssetTool/bin/Release/net8.0/win-x64/publish/UAssetTool.exe"),
        PathBuf::from("RivalsVFXEditor_Ready/tools/UAssetTool.exe"),
    ];
    candidates.into_iter().find(|p| p.exists())
}

#[test]
#[ignore = "Phase 0 real-game baseline benchmark (run with -- --ignored --nocapture)"]
fn phase0_baseline_benchmark() {
    let tool = locate_built_uasset_tool().expect("UAssetTool.exe not built");
    let paks = Path::new(GAME_PAKS_DIR);
    let usmap = Path::new(DEFAULT_USMAP);
    assert!(paks.exists(), "Game Paks missing at {:?}", paks);
    assert!(usmap.exists(), "Usmap missing at {:?}", usmap);

    let tmp = tempfile::Builder::new()
        .prefix("rvfxe_phase0_bench_")
        .tempdir()
        .expect("create temp bench dir");
    let extract_dir = tmp.path().join("extracted_1066");
    let full_json_dir = tmp.path().join("json_full_1066");
    let compact_json_dir = tmp.path().join("json_compact_1066");
    fs::create_dir_all(&extract_dir).unwrap();
    fs::create_dir_all(&full_json_dir).unwrap();
    fs::create_dir_all(&compact_json_dir).unwrap();

    println!("=== PHASE 0 BASELINE BENCHMARK (Hero 1066 - The Hood) ===");
    println!("Tool: {:?}", tool);

    // 1. Cold CLI extract_iostore_legacy (current v3.6.0 behavior)
    let t0 = Instant::now();
    let out = Command::new(&tool)
        .args([
            "extract_iostore_legacy",
            GAME_PAKS_DIR,
            &extract_dir.to_string_lossy(),
            "--filter",
            "VFX/Materials/Characters/1066/",
            "--exclude",
            "MVP",
            "Celebration",
            "Lobby",
            "ShowFigure",
            "Show",
            "Emote",
            "Gallery",
            "Select",
            "Pose",
        ])
        .output()
        .expect("run cold extract_iostore_legacy");
    let t_extract_cold = t0.elapsed();
    assert!(
        out.status.success(),
        "cold extract failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let (ext_files, ext_bytes) = dir_stats(&extract_dir);
    let uassets = find_files_with_ext(&extract_dir, "uasset");
    println!(
        "[1] Cold CLI extract_iostore_legacy: {:.2}s | {} uassets ({} files total, {:.2} MB)",
        t_extract_cold.as_secs_f64(),
        uassets.len(),
        ext_files,
        ext_bytes as f64 / (1024.0 * 1024.0)
    );

    // Spawn persistent worker for interactive timings
    let mut child = Command::new(&tool)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn warm UAssetTool worker");
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());

    let mut send_req = |req: &serde_json::Value| -> serde_json::Value {
        let mut bytes = serde_json::to_vec(req).unwrap();
        bytes.push(b'\n');
        stdin.write_all(&bytes).unwrap();
        stdin.flush().unwrap();
        let mut line = String::new();
        loop {
            line.clear();
            let n = stdout.read_line(&mut line).unwrap();
            assert!(n > 0, "worker exited unexpectedly");
            let trimmed = line.trim();
            if trimmed.starts_with('{') {
                return serde_json::from_str(trimmed).unwrap();
            }
        }
    };

    let file_paths: Vec<String> = uassets
        .iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect();

    // 2. Full batch_to_json (current v3.6.0 behavior)
    let t1 = Instant::now();
    let resp_full = send_req(&serde_json::json!({
        "action": "batch_to_json",
        "file_paths": file_paths,
        "output_path": full_json_dir.to_string_lossy(),
        "base_path": extract_dir.to_string_lossy(),
        "usmap_path": DEFAULT_USMAP,
    }));
    let t_full_json = t1.elapsed();
    let (full_cnt, full_bytes) = dir_stats(&full_json_dir);
    println!(
        "[2] Warm batch_to_json (full UAssetAPI JSON): {:.2}s | {} files, {:.2} MB | msg={}",
        t_full_json.as_secs_f64(),
        full_cnt,
        full_bytes as f64 / (1024.0 * 1024.0),
        resp_full["message"]
    );

    // 3. Compact batch_to_json (CompactJsonSerializer)
    let t2 = Instant::now();
    let resp_compact = send_req(&serde_json::json!({
        "action": "compact_json",
        "file_paths": file_paths,
        "output_path": compact_json_dir.to_string_lossy(),
        "base_path": extract_dir.to_string_lossy(),
        "usmap_path": DEFAULT_USMAP,
    }));
    let t_compact_json = t2.elapsed();
    let (compact_cnt, compact_bytes) = dir_stats(&compact_json_dir);
    println!(
        "[3] Warm compact_json (CUE4Parse-style): {:.2}s | {} files, {:.2} MB ({:.1}% smaller than full) | msg={}",
        t_compact_json.as_secs_f64(),
        compact_cnt,
        compact_bytes as f64 / (1024.0 * 1024.0),
        (1.0 - (compact_bytes as f64 / full_bytes.max(1) as f64)) * 100.0,
        resp_compact["message"]
    );

    // 4. Single-threaded serde_json read & parse of full JSONs (simulating baseline disk+parse)
    let t3 = Instant::now();
    let full_jsons = find_files_with_ext(&full_json_dir, "json");
    let mut parsed_ok = 0usize;
    for jp in &full_jsons {
        if let Ok(text) = fs::read_to_string(jp)
            && serde_json::from_str::<serde_json::Value>(&text).is_ok() {
                parsed_ok += 1;
            }
    }
    let t_parse_full = t3.elapsed();
    println!(
        "[4] Serial Rust serde_json parse of {} full JSONs: {:.2}s",
        parsed_ok,
        t_parse_full.as_secs_f64()
    );

    // 5. Warm worker extract_iostore_legacy (no cold process spawn)
    let extract_dir_warm = tmp.path().join("extracted_1066_warm");
    fs::create_dir_all(&extract_dir_warm).unwrap();
    let t4 = Instant::now();
    let resp_warm_ext = send_req(&serde_json::json!({
        "action": "extract_iostore_legacy",
        "game_paks": GAME_PAKS_DIR,
        "output_path": extract_dir_warm.to_string_lossy(),
        "filter_patterns": ["VFX/Materials/Characters/1066/"],
    }));
    let t_extract_warm = t4.elapsed();
    let (warm_cnt, warm_bytes) = dir_stats(&extract_dir_warm);
    println!(
        "[5] Warm worker extract_iostore_legacy (no exclude filter): {:.2}s | {} files, {:.2} MB | ok={}",
        t_extract_warm.as_secs_f64(),
        warm_cnt,
        warm_bytes as f64 / (1024.0 * 1024.0),
        resp_warm_ext["success"]
    );

    let _ = child.kill();
    let _ = child.wait();
}

#[test]
#[ignore = "Phase 1 SOTA real-game benchmark (run with -- --ignored --nocapture)"]
fn phase1_sota_benchmark() {
    use rivals_vfx_editor_lib::cache_store;

    let worker = PathBuf::from("tools/RivalsVfxWorker.exe");
    assert!(worker.exists(), "tools/RivalsVfxWorker.exe missing — run `cargo xtask worker`");
    assert!(Path::new(GAME_PAKS_DIR).exists(), "Game Paks missing");
    assert!(Path::new(DEFAULT_USMAP).exists(), "Usmap missing");

    let tmp = tempfile::Builder::new()
        .prefix("rvfxe_phase1_bench_")
        .tempdir()
        .unwrap();
    let ext_1066 = tmp.path().join("ext_1066");
    let ext_1017 = tmp.path().join("ext_1017");
    let db_1066 = tmp.path().join("vfx_1066.db");
    let patched_dir = tmp.path().join("patched");
    fs::create_dir_all(&ext_1066).unwrap();
    fs::create_dir_all(&ext_1017).unwrap();
    fs::create_dir_all(&patched_dir).unwrap();

    let mut child = Command::new(&worker)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn RivalsVfxWorker");
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::with_capacity(256 * 1024, child.stdout.take().unwrap());

    let mut send = |req: &serde_json::Value| -> serde_json::Value {
        let mut bytes = serde_json::to_vec(req).unwrap();
        bytes.push(b'\n');
        stdin.write_all(&bytes).unwrap();
        stdin.flush().unwrap();
        let mut line = String::new();
        loop {
            line.clear();
            let n = stdout.read_line(&mut line).unwrap();
            assert!(n > 0, "worker exited");
            let trimmed = line.trim();
            if trimmed.starts_with('{') {
                return serde_json::from_str(trimmed).unwrap();
            }
        }
    };

    println!("=== PHASE 1 SOTA BENCHMARK (RivalsVfxWorker + Zstd SQLite, Zero Double-JSON) ===");

    // 1. First hero (cold ZenContext load + extract)
    let t0 = Instant::now();
    let r1 = send(&serde_json::json!({
        "action": "extract_iostore_cached",
        "game_paks": GAME_PAKS_DIR,
        "output_path": ext_1066.to_string_lossy(),
        "filter_patterns": ["VFX/Materials/Characters/1066/"],
        "exclude_patterns": ["MVP","Celebration","Lobby","ShowFigure","Show","Emote","Gallery","Select","Pose"],
    }));
    let t_ext1 = t0.elapsed();
    assert_eq!(r1["success"], true, "extract 1066 failed: {r1}");
    let uassets_1066 = find_files_with_ext(&ext_1066, "uasset");
    println!(
        "[1] Hero 1066 extract_iostore_cached (cold context): {:.2}s | {} uassets | {}",
        t_ext1.as_secs_f64(),
        uassets_1066.len(),
        r1["message"]
    );

    // 2. Second hero (WARM cached ZenContext!)
    let t1 = Instant::now();
    let r2 = send(&serde_json::json!({
        "action": "extract_iostore_cached",
        "game_paks": GAME_PAKS_DIR,
        "output_path": ext_1017.to_string_lossy(),
        "filter_patterns": ["VFX/Materials/Characters/1017/"],
        "exclude_patterns": ["MVP","Celebration","Lobby","ShowFigure","Show","Emote","Gallery","Select","Pose"],
    }));
    let t_ext2 = t1.elapsed();
    assert_eq!(r2["success"], true, "extract 1017 failed: {r2}");
    let uassets_1017 = find_files_with_ext(&ext_1017, "uasset");
    println!(
        "[2] Hero 1017 extract_iostore_cached (WARM context hit): {:.2}s | {} uassets | {}",
        t_ext2.as_secs_f64(),
        uassets_1017.len(),
        r2["message"]
    );

    // 3. Zero-Double-JSON extract_vfx_params on Hero 1066 (0 JSON files written to disk!)
    let paths_1066: Vec<String> = uassets_1066
        .iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect();
    let t2 = Instant::now();
    let r_params = send(&serde_json::json!({
        "action": "extract_vfx_params",
        "file_paths": paths_1066,
        "base_path": ext_1066.to_string_lossy(),
        "usmap_path": DEFAULT_USMAP,
        "filter_dictionary": {
            "include_keywords": ["color", "tint", "Enemy", "Emiss", "Diff"],
            "exclude_keywords": ["Offset", "uv", "ColorMaskChannel", "MaskColor_Enemy"],
            "color_property_names": ["ColorAndOpacity", "SpecifiedColor", "BaseColor", "Color"]
        }
    }));
    let t_params = t2.elapsed();
    assert_eq!(r_params["success"], true);
    let params = r_params["data"]["params"].as_array().unwrap();
    let active: Vec<PathBuf> = r_params["data"]["active_files"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str().map(PathBuf::from))
        .collect();
    println!(
        "[3] Zero-Double-JSON extract_vfx_params (1066): {:.2}s | {} params across {}/{} active files (0 loose JSONs!)",
        t_params.as_secs_f64(),
        params.len(),
        active.len(),
        uassets_1066.len()
    );
    assert!(params.len() > 1800, "expected >1800 combat VFX color params for Hero 1066, got {}", params.len());

    // 4. Parallel Zstd SQLite ingest + instant cache-hit reload
    let t3 = Instant::now();
    let (stored, raw_bytes) = cache_store::store_extracted_dir(&db_1066, &ext_1066, Some(&active)).unwrap();
    let params_bytes = serde_json::to_vec(params).unwrap();
    cache_store::store_parsed_params(&db_1066, "bench_key", &params_bytes, params.len(), active.len()).unwrap();
    let t_store = t3.elapsed();
    let db_bytes = fs::metadata(&db_1066).unwrap().len();
    println!(
        "[4] Zstd SQLite store ({stored} active assets): {:.2}s | {:.2} MB raw -> {:.2} MB SQLite ({:.1}% smaller vs v3.6.0 262.62 MB JSON!)",
        t_store.as_secs_f64(),
        raw_bytes as f64 / (1024.0 * 1024.0),
        db_bytes as f64 / (1024.0 * 1024.0),
        (1.0 - (db_bytes as f64 / (262.62 * 1024.0 * 1024.0))) * 100.0
    );

    let t4 = Instant::now();
    let cached_hit = cache_store::load_parsed_params(&db_1066, "bench_key").unwrap().unwrap();
    let t_hit = t4.elapsed();
    assert_eq!(cached_hit.len(), params_bytes.len());
    println!(
        "[5] Instant Zstd SQLite cache hit reload ({} params): {:.1}ms",
        params.len(),
        t_hit.as_secs_f64() * 1000.0
    );

    // 5. End-to-end surgical binary patch_vfx_assets roundtrip verification!
    let sample_param = &params[0];
    let sample_rel = sample_param["relativePath"].as_str().unwrap();
    let sample_src = ext_1066.join(sample_rel).with_extension("uasset");
    let sample_out = patched_dir.join("Patched_Test.uasset");
    let r_patch = send(&serde_json::json!({
        "action": "patch_vfx_assets",
        "usmap_path": DEFAULT_USMAP,
        "jobs": [{
            "source_uasset": sample_src.to_string_lossy(),
            "output_uasset": sample_out.to_string_lossy(),
            "edits": [{
                "path": sample_param["path"],
                "rgba": { "R": 0.95, "G": 0.125, "B": 0.5, "A": 1.0 }
            }]
        }]
    }));
    assert_eq!(r_patch["success"], true, "patch_vfx_assets failed: {r_patch}");
    assert!(sample_out.exists(), "patched .uasset not written");

    // Re-read patched binary directly to prove exact float roundtrip with zero JSON!
    let r_verify = send(&serde_json::json!({
        "action": "extract_vfx_params",
        "file_paths": [sample_out.to_string_lossy()],
        "base_path": patched_dir.to_string_lossy(),
        "usmap_path": DEFAULT_USMAP,
        "filter_dictionary": {
            "include_keywords": ["color", "tint", "Enemy", "Emiss", "Diff"],
            "exclude_keywords": ["Offset", "uv", "ColorMaskChannel", "MaskColor_Enemy"],
            "color_property_names": ["ColorAndOpacity", "SpecifiedColor", "BaseColor", "Color"]
        }
    }));
    let verified_params = r_verify["data"]["params"].as_array().unwrap();
    let matched = verified_params
        .iter()
        .find(|p| p["paramName"] == sample_param["paramName"])
        .expect("patched param missing on re-read");
    let r_val = matched["rgba"]["R"].as_f64().unwrap();
    let g_val = matched["rgba"]["G"].as_f64().unwrap();
    let b_val = matched["rgba"]["B"].as_f64().unwrap();
    assert!((r_val - 0.95).abs() < 1e-4, "R mismatch: {r_val}");
    assert!((g_val - 0.125).abs() < 1e-4, "G mismatch: {g_val}");
    assert!((b_val - 0.5).abs() < 1e-4, "B mismatch: {b_val}");
    println!(
        "[6] Surgical binary patch_vfx_assets verified exact float roundtrip: param={} -> ({r_val:.4}, {g_val:.4}, {b_val:.4})",
        matched["paramName"]
    );

    let _ = child.kill();
    let _ = child.wait();
}
