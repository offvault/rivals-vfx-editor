# Rivals VFX Editor — Engineering & Autonomy Rules (`sota-2026`)

## Branch & Safety Invariants
- Never modify, rewrite, force-push, or delete `custom` (`v3.6.0-fea6d29` fallback). Do all work on `sota-2026`.
- Only stop for confirmation if an action would destroy `custom` or external user data/mod exports, a required dependency is genuinely unavailable, or a verification failure exposes an irresolvable design tradeoff.

## Architecture & Tooling Decisions
- **Rust core owns bytes & heavy compute:** IoStore/Pak container indexing & extraction (`retoc-rivals` / `repak-rivals` compiled natively), cache storage (`rusqlite` with `WAL` + `auto_vacuum = INCREMENTAL` + `zstd` blobs — never blocking full-DB `VACUUM` on partial clears), parallel asset parsing/patching (`rayon` + `sonic-rs`), `.usmap`/Oodle management, mod staging, `.zip` archiving, and diagnostic telemetry (`Channel` streaming + `mimalloc` allocator on Windows).
- **C# `.NET` (`UAssetToolRivals`) compiled from local source (`dotnet`):** Preserves 100% NetEase Marvel Rivals `.uasset` cooked property serialization compatibility (`FGameplayTagContainer`, `NiagaraSystem`, unversioned `.usmap`). Zero Python, Go, or external cold-CLI dependencies anywhere in runtime or build (`xtask`).
- **Benchmark-governed worker vs NativeAOT FFI:** Default to crash-isolated persistent warm worker with compact/batched IPC; only enable in-process NativeAOT `UAssetTool.dll` FFI if Phase 0/1 benchmarks on real game containers show pipe serialization dominates *and* Rust SQLite WAL delta auto-save protects active sessions.
- **UI owns lightweight param model & delta undo:** Frontend uses latest **stable** React, TypeScript, Vite, Tailwind CSS v4 (`@tailwindcss/vite`), Zustand with selector subscriptions, `@tanstack/react-virtual` (guarded cleanly when React Compiler is enabled), Oxlint/Oxfmt, and Vitest. No `-alpha`/`-beta`/`-rc` crates or packages.

## Verification Gate
Every milestone must pass:
1. Golden parity tests against `v3.6.0` `.rvfxp` Master Workspaces and `.utoc`/`.ucas`/`.pak`/`.zip` outputs.
2. `cargo test`, `cargo clippy -- -D warnings`, `oxlint`, `oxfmt --check`, `tsc --noEmit`, `vitest run`, and full release build.
