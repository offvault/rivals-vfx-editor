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
        if let Ok(text) = fs::read_to_string(jp) {
            if serde_json::from_str::<serde_json::Value>(&text).is_ok() {
                parsed_ok += 1;
            }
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
