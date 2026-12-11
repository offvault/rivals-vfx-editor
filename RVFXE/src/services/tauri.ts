/**
 * Tauri API wrappers with typed interfaces.
 * Centralizes all Tauri interop in one place.
 */
import type {
  AppSettings,
  BatchConversionResult,
  FilterDictionary,
  HeroRosterResult,
  HeroVfxResult,
  AssetIndexResult,
  UsmapStatus,
  TelemetrySnapshot,
} from "@/types";

const { invoke } = (window as any).__TAURI__.core;
const { listen } = (window as any).__TAURI__.event;
const { open: openDialog, save: saveDialog } = (window as any).__TAURI__.dialog;
const { readDir, readTextFile, writeTextFile, stat, mkdir } = (window as any).__TAURI__.fs;

// Re-export listen for event subscriptions
export { listen, openDialog, saveDialog, readDir, readTextFile, writeTextFile, stat, mkdir };

export async function createDirectory(path: string): Promise<void> {
  return mkdir(path, { recursive: true });
}

// ===== Typed invoke wrappers =====

export async function getSettings(): Promise<AppSettings> {
  console.debug("[tauri] Loading settings...");
  return invoke("get_settings");
}

export async function setUsmapPath(path: string): Promise<void> {
  console.debug("[tauri] Setting usmap path:", path);
  return invoke("set_usmap_path", { path });
}

export async function setFilterDictionary(dictionary: FilterDictionary): Promise<void> {
  console.debug("[tauri] Saving filter dictionary");
  return invoke("set_filter_dictionary", { dictionary });
}

export async function setAutoClearCache(enabled: boolean): Promise<void> {
  console.debug("[tauri] Setting auto clear cache:", enabled);
  return invoke("set_auto_clear_cache", { enabled });
}

export async function setUiScale(scale: number): Promise<void> {
  console.debug("[tauri] Setting UI scale:", scale);
  return invoke("set_ui_scale", { scale });
}

export async function setHeaderMinimized(isMinimized: boolean): Promise<void> {
  console.debug("[tauri] Setting header minimized:", isMinimized);
  return invoke("set_header_minimized", { isMinimized });
}

export async function setPakReadyStructure(enabled: boolean): Promise<void> {
  console.debug("[tauri] Setting pak ready structure:", enabled);
  return invoke("set_pak_ready_structure", { enabled });
}

export async function setEnableTelemetry(enabled: boolean): Promise<void> {
  console.debug("[tauri] Setting enable telemetry:", enabled);
  return invoke("set_enable_telemetry", { enabled });
}

export async function getTelemetrySnapshot(): Promise<TelemetrySnapshot> {
  return invoke("get_telemetry_snapshot");
}

export async function getDiagnosticLogs(limit?: number): Promise<string[]> {
  return invoke("get_diagnostic_logs", { limit: limit ?? null });
}

export async function clearDiagnosticLogs(): Promise<void> {
  return invoke("clear_diagnostic_logs");
}

export async function openLogFolder(): Promise<void> {
  return invoke("open_log_folder");
}

export async function logFrontendMessage(level: string, message: string): Promise<void> {
  return invoke("log_frontend_message", { level, message });
}

export async function applyWebviewUiScale(scale: number): Promise<void> {
  const tauriGlobal = (window as any).__TAURI__;
  const webviewApi = tauriGlobal?.webviewWindow;
  const currentWebview = webviewApi?.getCurrentWebviewWindow?.();

  if (currentWebview?.setZoom) {
    console.debug("[tauri] Applying UI scale via setZoom:", scale);
    await currentWebview.setZoom(scale);
    return;
  }

  if (currentWebview?.setZoomFactor) {
    console.debug("[tauri] Applying UI scale via setZoomFactor:", scale);
    await currentWebview.setZoomFactor(scale);
    return;
  }

  // Fallback for environments where the webview API is unavailable.
  console.debug("[tauri] Webview zoom API unavailable, applying CSS zoom fallback:", scale);
  document.documentElement.style.zoom = `${scale}`;
}

export async function getCacheInfo(): Promise<{ file_count: number; total_size_bytes: number }> {
  console.debug("[tauri] Getting cache info...");
  return invoke("get_cache_info");
}

export async function clearCache(): Promise<void> {
  console.debug("[tauri] Clearing cache...");
  return invoke("clear_cache");
}

export async function getHeroBrowserCacheInfo(): Promise<{
  file_count: number;
  total_size_bytes: number;
}> {
  return invoke("get_hero_browser_cache_info");
}

export async function getVfxCacheInfo(): Promise<{ file_count: number; total_size_bytes: number }> {
  return invoke("get_vfx_cache_info");
}

export async function clearHeroBrowserCache(): Promise<void> {
  return invoke("clear_hero_browser_cache");
}

export async function clearVfxCache(): Promise<void> {
  return invoke("clear_vfx_cache");
}

export async function openCacheFolder(): Promise<void> {
  return invoke("open_cache_folder");
}

export async function openFolder(path: string): Promise<void> {
  console.debug("[tauri] Opening folder:", path);
  return invoke("open_folder", { path });
}

export async function batchConvertUassetsToJson(
  uassetPaths: string[],
  rootPath: string,
): Promise<BatchConversionResult> {
  console.debug("[tauri] Batch converting", uassetPaths.length, "uassets to JSON");
  return invoke("batch_convert_uassets_to_json", { uassetPaths, rootPath });
}

export async function batchConvertJsonsToUassets(
  jsonPaths: string[],
  outputDir: string,
): Promise<BatchConversionResult> {
  console.debug("[tauri] Batch converting", jsonPaths.length, "JSONs to uassets");
  return invoke("batch_convert_jsons_to_uassets", { jsonPaths, outputDir });
}

export async function logUniqueParams(paramNames: string[]): Promise<void> {
  console.debug("[tauri] Logging", paramNames.length, "unique param names");
  return invoke("log_unique_params", { paramNames });
}

// ===== Hero VFX Browser =====

export async function setPaksPath(path: string): Promise<void> {
  console.debug("[tauri] Setting paks path:", path);
  return invoke("set_paks_path", { path });
}

export async function getHeroRoster(forceRefresh = false): Promise<HeroRosterResult> {
  console.debug("[tauri] Getting hero roster, forceRefresh=", forceRefresh);
  return invoke("get_hero_roster", { forceRefresh });
}

export async function batchExtractHeroIcons(heroIds: string[]): Promise<void> {
  console.debug("[tauri] Batch extracting hero icons for:", heroIds.length, "heroes");
  return invoke("batch_extract_hero_icons", { heroIds });
}

export async function getHeroIconDataUrl(heroId: string): Promise<string> {
  console.debug("[tauri] Getting hero icon data URL for:", heroId);
  return invoke("get_hero_icon_data_url", { heroId });
}

export async function extractHeroVfx(
  heroId: string,
  koMode = false,
  forceRefresh = false,
): Promise<HeroVfxResult> {
  console.debug(
    "[tauri] Extracting hero VFX/KO for:",
    heroId,
    "koMode:",
    koMode,
    "forceRefresh:",
    forceRefresh,
  );
  return invoke("extract_hero_vfx", { heroId, koMode, forceRefresh });
}

// ===== Manual Extraction =====

export async function listGameAssets(forceRefresh = false): Promise<AssetIndexResult> {
  console.debug("[tauri] Listing game assets, forceRefresh=", forceRefresh);
  return invoke("list_game_assets", { forceRefresh });
}

export async function extractManualAssets(assetPaths: string[]): Promise<HeroVfxResult> {
  console.debug("[tauri] Extracting", assetPaths.length, "manually queued assets");
  return invoke("extract_manual_assets", { assetPaths });
}

export async function getManualCacheInfo(): Promise<{
  file_count: number;
  total_size_bytes: number;
}> {
  return invoke("get_manual_cache_info");
}

export async function clearManualCache(): Promise<void> {
  return invoke("clear_manual_cache");
}

// ===== Usmap Management =====

export async function checkUsmapStatus(): Promise<UsmapStatus> {
  console.debug("[tauri] Checking usmap status...");
  return invoke("check_usmap_status");
}

export async function scanDirectoryForUassets(directory: string): Promise<string[]> {
  console.debug("[tauri] Scanning directory for uassets:", directory);
  return invoke("scan_directory_for_uassets", { directory });
}

export async function batchConvertDirectory(directory: string): Promise<HeroVfxResult> {
  console.debug("[tauri] Batch converting directory:", directory);
  return invoke("batch_convert_directory", { directory });
}

export async function batchConvertFiles(
  uassetPaths: string[],
  basePath: string,
): Promise<HeroVfxResult> {
  console.debug("[tauri] Batch converting", uassetPaths.length, "files");
  return invoke("batch_convert_files", { uassetPaths, basePath });
}

export async function fetchLatestUsmap(): Promise<UsmapStatus> {
  console.debug("[tauri] Fetching latest usmap...");
  return invoke("fetch_latest_usmap");
}

export interface UpdateVfxModResult {
  success: boolean;
  message: string;
  output_path?: string;
}

export async function updateVfxMod(
  modPath: string,
  usmapPath: string | null,
  outputDir: string,
): Promise<UpdateVfxModResult> {
  console.debug("[tauri] Updating mod:", modPath, "with usmap:", usmapPath, "output:", outputDir);
  return invoke("update_vfx_mod", { modPath, usmapPath, outputDir });
}

export async function packageIostoreMod(options: {
  mod_name: string;
  output_dir: string;
  json_paths: string[];
  target_format: string;
  compress: boolean;
  create_zip: boolean;
  bundle_name?: string | null;
}): Promise<import("@/types").ModPackageResult> {
  console.debug(
    "[tauri] Packaging IoStore mod:",
    options.mod_name,
    "format:",
    options.target_format,
  );
  return invoke("package_iostore_mod", { options });
}

export async function createBundleZip(
  bundleName: string,
  outputDir: string,
  filePaths: string[],
): Promise<string> {
  console.debug("[tauri] Creating bundle zip:", bundleName, "files:", filePaths.length);
  return invoke("create_bundle_zip", { bundleName, outputDir, filePaths });
}

export async function pruneUnusedHeroAssets(
  jsonPaths: string[],
  uassetPaths: string[],
): Promise<number> {
  console.debug(
    "[tauri] Pruning unused hero assets: json =",
    jsonPaths.length,
    "uasset =",
    uassetPaths.length,
  );
  return invoke("prune_unused_hero_assets", { jsonPaths, uassetPaths });
}

export async function cleanupTempFiles(paths: string[]): Promise<number> {
  return invoke("cleanup_temp_files", { paths });
}

// ===== SOTA Zero-Double-JSON Pipeline (Tauri Channel + Zstd SQLite) =====

export interface FastProgressEvent {
  stage: string;
  current: number;
  total: number;
  message: string;
  done: boolean;
}

export interface FastVfxLoadResult {
  heroId: string;
  cacheScope: string;
  params: import("@/types").ColorParam[];
  assetKeyMap: Record<string, string>;
  activeAssetKeys: string[];
  cached: boolean;
  prunedCount: number;
  elapsedMs: number;
  error: string | null;
}

export interface AssetPatchPayload {
  relativePath: string;
  cacheKey?: string | null;
  sourceUasset?: string | null;
  edits: { path: (string | number)[]; rgba: import("@/types").RGBA }[];
}

export interface FastModPackageOptions {
  modName: string;
  outputDir: string;
  cacheScope: string;
  targetFormat: "iostore" | "raw_uassets";
  compress: boolean;
  createZip: boolean;
  bundleName?: string | null;
  pakReady: boolean;
  exportJsonDumps: boolean;
  assets: AssetPatchPayload[];
}

function createProgressChannel(onProgress?: (event: FastProgressEvent) => void): unknown {
  const ChannelCtor = (window as any).__TAURI__?.core?.Channel;
  const channel = new ChannelCtor();
  channel.onmessage = (msg: FastProgressEvent) => {
    onProgress?.(msg);
  };
  return channel;
}

export async function loadHeroVfxFast(
  heroId: string,
  koMode = false,
  forceRefresh = false,
  onProgress?: (event: FastProgressEvent) => void,
): Promise<FastVfxLoadResult> {
  const onProgressChannel = createProgressChannel(onProgress);
  return invoke("load_hero_vfx_fast", {
    heroId,
    koMode,
    forceRefresh,
    onProgress: onProgressChannel,
  });
}

export async function extractManualVfxFast(
  assetPaths: string[],
  onProgress?: (event: FastProgressEvent) => void,
): Promise<FastVfxLoadResult> {
  const onProgressChannel = createProgressChannel(onProgress);
  return invoke("extract_manual_vfx_fast", {
    assetPaths,
    onProgress: onProgressChannel,
  });
}

export async function extractDiskUassetsFast(
  uassetPaths: string[],
  basePath: string,
  onProgress?: (event: FastProgressEvent) => void,
): Promise<FastVfxLoadResult> {
  const onProgressChannel = createProgressChannel(onProgress);
  return invoke("extract_disk_uassets_fast", {
    uassetPaths,
    basePath,
    onProgress: onProgressChannel,
  });
}

export async function packageVfxModFast(
  options: FastModPackageOptions,
  onProgress?: (event: FastProgressEvent) => void,
): Promise<import("@/types").ModPackageResult> {
  const onProgressChannel = createProgressChannel(onProgress);
  return invoke("package_vfx_mod_fast", {
    options,
    onProgress: onProgressChannel,
  });
}

export async function saveWorkspaceWal(snapshotJson: string): Promise<void> {
  return invoke("save_workspace_wal", { snapshotJson });
}

export async function loadWorkspaceWal(): Promise<string | null> {
  return invoke("load_workspace_wal");
}

export async function clearWorkspaceWal(): Promise<void> {
  return invoke("clear_workspace_wal");
}
