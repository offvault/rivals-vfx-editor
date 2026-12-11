use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("xtask parent dir")
        .to_path_buf()
}

fn run_cmd(program: &str, args: &[&str], cwd: &Path) -> Result<(), String> {
    println!("> {} {}", program, args.join(" "));
    let status = Command::new(program)
        .args(args)
        .current_dir(cwd)
        .status()
        .map_err(|e| format!("Failed to launch {program}: {e}"))?;
    if !status.success() {
        return Err(format!("{program} exited with status {status}"));
    }
    Ok(())
}

fn build_worker(root: &Path) -> Result<PathBuf, String> {
    println!("=== Building RivalsVfxWorker from source (.NET) ===");
    let csproj = root.join("tools-src/RivalsVfxWorker/RivalsVfxWorker.csproj");
    run_cmd(
        "dotnet",
        &[
            "publish",
            &csproj.to_string_lossy(),
            "-c",
            "Release",
            "-r",
            "win-x64",
            "--no-self-contained",
            "-p:PublishSingleFile=true",
            "-p:IncludeNativeLibrariesForSelfExtract=true",
        ],
        root,
    )?;

    let published = root.join(
        "tools-src/RivalsVfxWorker/bin/Release/net8.0/win-x64/publish/RivalsVfxWorker.exe",
    );
    if !published.exists() {
        return Err(format!("Published worker missing at {:?}", published));
    }

    // Mirror into tools/RivalsVfxWorker.exe for Tauri bundling & dev lookup
    let tools_dir = root.join("tools");
    fs::create_dir_all(&tools_dir).map_err(|e| e.to_string())?;
    let dest = tools_dir.join("RivalsVfxWorker.exe");
    fs::copy(&published, &dest).map_err(|e| format!("Failed copying worker: {e}"))?;
    println!("✓ Built worker -> {}", dest.display());
    Ok(dest)
}

fn build_frontend(root: &Path) -> Result<(), String> {
    println!("=== Building Frontend (RVFXE) ===");
    let fe = root.join("RVFXE");
    #[cfg(windows)]
    let npm = "npm.cmd";
    #[cfg(not(windows))]
    let npm = "npm";
    run_cmd(npm, &["run", "build"], &fe)
}

fn check_all(root: &Path) -> Result<(), String> {
    println!("=== Running Full Verification Suite ===");
    let fe = root.join("RVFXE");
    #[cfg(windows)]
    let npm = "npm.cmd";
    #[cfg(not(windows))]
    let npm = "npm";

    run_cmd(npm, &["run", "lint"], &fe)?;
    run_cmd(npm, &["run", "format:check"], &fe)?;
    run_cmd(npm, &["run", "typecheck"], &fe)?;
    run_cmd(npm, &["run", "test"], &fe)?;
    run_cmd("cargo", &["test", "--workspace"], root)?;
    run_cmd(
        "cargo",
        &["clippy", "--workspace", "--all-targets", "--", "-D", "warnings"],
        root,
    )?;
    println!("✓ All checks passed with zero errors!");
    Ok(())
}

fn deploy_portable(root: &Path, worker_exe: &Path) -> Result<(), String> {
    let app_exe = root.join("target/release/rivals-vfx-editor.exe");
    if !app_exe.exists() {
        return Err(format!("Release binary missing at {:?}", app_exe));
    }

    let targets = [
        root.join("RivalsVFXEditor_Ready"),
        PathBuf::from(r"C:\Users\vault\Downloads\Compressed\Marvel Rivals Mods\VFX Editor"),
    ];

    for dir in targets {
        if !dir.exists() {
            fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        }
        let tools_dir = dir.join("tools");
        fs::create_dir_all(&tools_dir).map_err(|e| e.to_string())?;
        fs::copy(&app_exe, dir.join("rivals-vfx-editor.exe"))
            .map_err(|e| format!("Failed deploying exe to {}: {e}", dir.display()))?;
        fs::copy(worker_exe, tools_dir.join("RivalsVfxWorker.exe"))
            .map_err(|e| format!("Failed deploying worker to {}: {e}", tools_dir.display()))?;
        println!("✓ Deployed portable bundle -> {}", dir.display());
    }
    Ok(())
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    let cmd = args.first().map(|s| s.as_str()).unwrap_or("help");
    let root = repo_root();

    let res = match cmd {
        "worker" => build_worker(&root).map(|_| ()),
        "frontend" => build_frontend(&root),
        "check" => check_all(&root),
        "release" => (|| -> Result<(), String> {
            let worker = build_worker(&root)?;
            build_frontend(&root)?;
            #[cfg(windows)]
            let npx = "npx.cmd";
            #[cfg(not(windows))]
            let npx = "npx";
            run_cmd(npx, &["@tauri-apps/cli", "build"], &root)?;
            deploy_portable(&root, &worker)?;
            Ok(())
        })(),
        _ => {
            println!("Usage: cargo xtask <worker|frontend|check|release>");
            Ok(())
        }
    };

    match res {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("xtask failed: {e}");
            ExitCode::FAILURE
        }
    }
}
