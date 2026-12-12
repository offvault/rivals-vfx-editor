import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import type {
  ColorParam,
  RGBA,
  AppSettings,
  CacheInfo,
  FilterDictionary,
  UassetSourceMap,
  FileObject,
  SessionEntry,
  RvfxpPresetV2,
  RvfxpRecipe,
  QueuedPresetSlot,
  ExportMatrixOptions,
  ExportSlotConfig,
  RvfxpSlot,
} from "@/types";
import { useHistory } from "@/hooks/useHistory";
import { useDebugLog } from "@/hooks/useDebugLog";
import { useKeyboard } from "@/hooks/useKeyboard";
import { useFilterStore } from "@/stores/useFilterStore";
import { useUiStore } from "@/stores/useUiStore";
import { useColorControlsStore } from "@/stores/useColorControlsStore";
import {
  hexToRgba,
  applyColorToParam,
  applyHueShiftToRgba,
  rgbToHsl,
  generateProceduralColors,
  inferRecipeFromLegacySession,
  applyRecipeToParams,
  isEnemyParameter,
} from "@/utils/color";
import {
  setNestedValue,
  getFileName,
  normalizePath,
  pathsMatchSuffix,
  getPakReadyRelativePath,
  formatCustomLabel,
} from "@/utils/helpers";
import { parseJsonAndExtractColors } from "@/services/colorParser";
import * as tauri from "@/services/tauri";
import { Header } from "@/components/Header";
import { DebugConsole } from "@/components/DebugConsole";
import { GlobalControls } from "@/components/GlobalControls";
import { ParameterTable } from "@/components/ParameterTable";
import { ColorRangeFilter } from "@/components/ColorRangeFilter";
import { LumaRangeFilter } from "@/components/LumaRangeFilter";
import { LoadFilesPanel } from "@/components/LoadFilesPanel";
import { ManualExtractionPage } from "@/components/ManualExtractionPage";
import { StyledPanel } from "@/components/ui";
import {
  SettingsModal,
  FilterSettingsModal,
  ConversionProgressOverlay,
  HeroBrowserModal,
  AutoTwelveColorModal,
  RvfxpImportModal,
  VfxUpdaterModal,
  SaveModModal,
  DiagnosticConsoleModal,
} from "@/components/modals";
import "./index.css";
import "../css/fonts.css";
import "../css/style.css";

const DEFAULT_FILTER_DICTIONARY: FilterDictionary = {
  include_keywords: [
    "color",
    "tint",
    "Enemy",
    "Emiss",
    "Diff",
    "XKTex3_Col",
    "rgb",
    "glow",
    "albedo",
    "fresnel",
    "liquid",
    "light",
    "core",
    "rim",
    "fx",
    "base",
  ],
  exclude_keywords: ["Offset", "uv", "ColorMaskChannel", "MaskColor_Enemy", "MI_Master"],
  color_property_names: [
    "ColorAndOpacity",
    "SpecifiedColor",
    "BaseColor",
    "HighlightColor",
    "FontTopColor",
    "FontButtomColor",
    "VectorParameter",
    "ShadowColor",
    "ContentColor",
    "OutlineColor",
    "Color",
    "TextColor",
    "BackgroundColor",
  ],
};

// Isolated state for each tab / hero slot in memory
interface HeroSlotWorkspace {
  slotId: string;
  heroId: string;
  heroName: string;
  customLabel: string;
  bundleGroup?: string;
  koMode: boolean;
  cacheScope?: string;
  colorParams: ColorParam[];
  originalFiles?: Record<string, any>;
  uassetSourceMap: UassetSourceMap;
  selectedParams: Set<string>;
  recipe?: RvfxpRecipe;
}

export function App() {
  // === CORE WORKSPACE STATE (FOR ACTIVE SLOT) ===
  const history = useHistory();
  const debug = useDebugLog();
  const {
    colorParams,
    recordHistory,
    handleUndo,
    handleRedo,
    historyIndex,
    historyLength,
    resetHistory,
    setInitialHistory,
    getOriginalParams,
  } = history;

  const selectAllRef = useRef<(() => void) | undefined>(undefined);
  const keyboard = useKeyboard(handleUndo, handleRedo, () => selectAllRef.current?.());
  const [originalFiles, setOriginalFiles] = useState<Record<string, any>>({});
  const [selectedParams, setSelectedParams] = useState<Set<string>>(new Set());
  const [lastSelectedIndex, setLastSelectedIndex] = useState<number | null>(null);
  const [activeCacheScope, setActiveCacheScope] = useState<string>("disk");

  // === MODULAR ZUSTAND STORES (SELECTOR-READY STATE SLICES) ===
  const {
    masterColor,
    setMasterColor,
    hueShiftValue,
    setHueShiftValue,
    shuffleColors,
    setShuffleColors,
    isProceduralShuffle,
    setIsProceduralShuffle,
    proceduralJitter,
    setProceduralJitter,
    brightnessMultiplier,
    setBrightnessMultiplier,
    opacityValue,
    setOpacityValue,
    preserveIntensity,
    setPreserveIntensity,
    ignoreGrayscale,
    setIgnoreGrayscale,
    applyToAllBatch,
    setApplyToAllBatch,
    addShuffleColor: handleAddShuffleColor,
    removeShuffleColor: handleRemoveShuffleColor,
    setShufflePaletteCount: handleSetShufflePaletteCount,
  } = useColorControlsStore();

  const {
    searchTerm,
    setSearchTerm,
    showGrayscale,
    setShowGrayscale,
    showColor,
    setShowColor,
    showEnemy,
    setShowEnemy,
    folders,
    setFolders,
    selectedFolders,
    setSelectedFolders,
    hueRange,
    setHueRange,
    lumaRange,
    setLumaRange,
    sortConfig,
    toggleFolder: handleFolderToggle,
    requestSort,
  } = useFilterStore();

  const {
    showSettings,
    setShowSettings,
    showFilterSettings,
    setShowFilterSettings,
    showHeroBrowser,
    setShowHeroBrowser,
    showManualExtraction,
    setShowManualExtraction,
    showVfxUpdater,
    setShowVfxUpdater,
    showConsole: showDiagnosticConsole,
    setShowConsole: setShowDiagnosticConsole,
    showSaveModal: showSaveModModal,
    setShowSaveModal: setShowSaveModModal,
    saveModalIsBatch,
    setSaveModalIsBatch,
    showAutoTwelveColor: showTwelveColorModal,
    setShowAutoTwelveColor: setShowTwelveColorModal,
    showRvfxpImport,
    setShowRvfxpImport,
    isConverting,
    setIsConverting,
    conversionProgress,
    setConversionProgress,
    saveStatus,
    setSaveStatus,
    isDraggingOver: isDragging,
    setIsDraggingOver: setIsDragging,
  } = useUiStore();

  const [activeRecipeTracker, setActiveRecipeTracker] = useState<Partial<RvfxpRecipe>>({});
  const [sessionName, setSessionName] = useState("YourProjectName");
  const [filterDictionary, setFilterDictionary] =
    useState<FilterDictionary>(DEFAULT_FILTER_DICTIONARY);

  // === CURRENT LOADED HERO TRACKING ===
  const [currentHeroId, setCurrentHeroId] = useState<string | null>(null);
  const [currentHeroName, setCurrentHeroName] = useState<string | null>(null);
  const [_isKoModeActive, setIsKoModeActive] = useState(false);

  // === ISOLATED BATCH SLOTS WORKSPACES ===
  const [batchSlots, setBatchSlots] = useState<HeroSlotWorkspace[]>([]);
  const [activeSlotId, setActiveSlotId] = useState<string | null>(null);
  const [isBatchMode, setIsBatchMode] = useState(false);

  // === SETTINGS & MODAL AUX STATE ===
  const [settings, setSettings] = useState<AppSettings>({
    usmapPath: null,
    paksPath: null,
    showDetailedErrors: true,
    autoClearCache: false,
    uiScale: 1,
    pakReadyStructure: true,
  });
  const [updaterInitialModPath, setUpdaterInitialModPath] = useState<string | null>(null);

  // === SMART RVFXP IMPORT STATE ===
  const [pendingRvfxp, setPendingRvfxp] = useState<{
    filePath: string;
    presetV2?: RvfxpPresetV2 | null;
    sessionData: SessionEntry[];
    detectedHeroId: string | null;
    detectedHeroName: string | null;
  } | null>(null);

  // === CACHE & USMAP STATE ===
  const [heroBrowserCacheInfo, setHeroBrowserCacheInfo] = useState<CacheInfo>({
    fileCount: 0,
    totalSizeBytes: 0,
  });
  const [vfxCacheInfo, setVfxCacheInfo] = useState<CacheInfo>({ fileCount: 0, totalSizeBytes: 0 });
  const [manualCacheInfo, setManualCacheInfo] = useState<CacheInfo>({
    fileCount: 0,
    totalSizeBytes: 0,
  });
  const [uassetSourceMap, setUassetSourceMap] = useState<UassetSourceMap>({});
  const [usmapLoading] = useState(false);

  // === PROGRESS LISTENER ===
  useEffect(() => {
    const unlistenPromise = tauri.listen("conversion-progress", (event: any) => {
      const { current, total, fileName } = event.payload;
      setConversionProgress({ current, total, fileName: fileName || "Processing..." });
    });
    return () => {
      unlistenPromise.then((unlisten: () => void) => unlisten());
    };
  }, []);

  // === REFRESH CACHE STATS WHEN SETTINGS MODAL OPENS ===
  useEffect(() => {
    if (showSettings) {
      Promise.all([
        tauri.getHeroBrowserCacheInfo(),
        tauri.getVfxCacheInfo(),
        tauri.getManualCacheInfo(),
      ])
        .then(([hb, vfx, manual]) => {
          setHeroBrowserCacheInfo({
            fileCount: hb.file_count,
            totalSizeBytes: hb.total_size_bytes,
          });
          setVfxCacheInfo({ fileCount: vfx.file_count, totalSizeBytes: vfx.total_size_bytes });
          setManualCacheInfo({
            fileCount: manual.file_count,
            totalSizeBytes: manual.total_size_bytes,
          });
        })
        .catch((err) => {
          console.error("[App] Failed to fetch cache info:", err);
        });
    }
  }, [showSettings]);

  // === LOAD SETTINGS FROM BACKEND ===
  useEffect(() => {
    const loadSettings = async () => {
      try {
        const loaded = await tauri.getSettings();
        setSettings(loaded);
        await tauri.applyWebviewUiScale(loaded.uiScale ?? 1);
        if (loaded.filterDictionary) {
          setFilterDictionary(loaded.filterDictionary);
        }
      } catch (err) {
        debug.addLog(`Failed to load settings: ${err}`);
      }
    };
    loadSettings();
  }, []);

  // === KEEP ACTIVE SLOT IN SYNC ===
  useEffect(() => {
    if (!activeSlotId || !isBatchMode) return;
    setBatchSlots((prev) =>
      prev.map((slot) => {
        if (slot.slotId === activeSlotId) {
          return {
            ...slot,
            colorParams: [...colorParams],
            originalFiles: { ...originalFiles },
            uassetSourceMap: { ...uassetSourceMap },
            selectedParams: new Set(selectedParams),
            customLabel: sessionName,
          };
        }
        return slot;
      }),
    );
  }, [
    colorParams,
    originalFiles,
    uassetSourceMap,
    selectedParams,
    sessionName,
    activeSlotId,
    isBatchMode,
  ]);

  // === ZERO-DOUBLE-JSON FAST HERO FETCH (ZSTD SQLITE + BINARY WORKER) ===
  const fetchHeroVfxData = useCallback(
    async (
      heroId: string,
      koMode: boolean,
      forceRefresh = false,
    ): Promise<{
      srcMap: UassetSourceMap;
      params: ColorParam[];
      originalFiles: Record<string, any>;
      cacheScope: string;
    }> => {
      const res = await tauri.loadHeroVfxFast(heroId, koMode, forceRefresh, (ev) => {
        setConversionProgress({
          current: ev.current,
          total: ev.total,
          fileName: ev.message,
        });
      });

      const srcMap: UassetSourceMap = {};
      for (const [displayRel, dbKey] of Object.entries(res.assetKeyMap)) {
        srcMap[displayRel] = { uassetPath: dbKey, jsonPath: "", cacheKey: dbKey };
      }

      debug.addLog(
        `[Hero ${heroId}] Loaded ${res.params.length} params in ${res.elapsedMs}ms (${res.cached ? "SQLite Zstd cache hit" : `${res.prunedCount} empty pruned, 0 loose JSONs`})`,
      );

      return {
        srcMap,
        params: res.params,
        originalFiles: {},
        cacheScope: res.cacheScope,
      };
    },
    [debug.addLog, setConversionProgress],
  );

  // === RECIPE COMPILER HELPER ===
  const compileCurrentRecipe = useCallback((): RvfxpRecipe => {
    return {
      mode: (activeRecipeTracker.mode ||
        (isProceduralShuffle
          ? "procedural"
          : shuffleColors.length > 1
            ? "shuffle"
            : "single")) as any,
      masterColor: activeRecipeTracker.masterColor || masterColor,
      shufflePalette: activeRecipeTracker.shufflePalette || [...shuffleColors],
      preserveIntensity: activeRecipeTracker.preserveIntensity ?? preserveIntensity,
      ignoreGrayscale: activeRecipeTracker.ignoreGrayscale ?? ignoreGrayscale,
      proceduralJitter:
        activeRecipeTracker.proceduralJitter ??
        (isProceduralShuffle ? proceduralJitter : undefined),
      brightnessMultiplier: activeRecipeTracker.brightnessMultiplier ?? brightnessMultiplier,
      opacityValue: activeRecipeTracker.opacityValue ?? opacityValue,
      hueShift: activeRecipeTracker.hueShift ?? hueShiftValue,
      enemyColor: activeRecipeTracker.enemyColor,
    };
  }, [
    activeRecipeTracker,
    isProceduralShuffle,
    shuffleColors,
    masterColor,
    preserveIntensity,
    ignoreGrayscale,
    proceduralJitter,
    brightnessMultiplier,
    opacityValue,
    hueShiftValue,
  ]);

  // === COLOR ACTIONS ===
  const handleParamChange = useCallback(
    (id: string, newRgba: RGBA) => {
      const newParams = colorParams.map((p) => (p.id === id ? { ...p, rgba: newRgba } : p));
      recordHistory(newParams);
    },
    [colorParams, recordHistory],
  );

  // === APPLY ACTIONS (WITH BATCH SYNC TOGGLE SUPPORT) ===
  const applyMasterColor = useCallback(() => {
    if (selectedParams.size === 0) {
      alert("No parameters selected.");
      return;
    }
    const newRgba = hexToRgba(masterColor);

    const selectedList = colorParams.filter((p) => selectedParams.has(p.id));
    const isEnemyOnlyApplication =
      selectedList.length > 0 && selectedList.every((p) => isEnemyParameter(p));
    const nonEnemyChromaticTotal = colorParams.filter(
      (p) => !isEnemyParameter(p) && (p.rgba.R !== p.rgba.G || p.rgba.G !== p.rgba.B),
    ).length;
    const selectedNonEnemyChromatic = selectedList.filter(
      (p) => !isEnemyParameter(p) && (p.rgba.R !== p.rgba.G || p.rgba.G !== p.rgba.B),
    ).length;
    const isFullApplication =
      !isEnemyOnlyApplication &&
      colorParams.length > 0 &&
      (selectedList.length >= Math.floor(colorParams.length * 0.8) ||
        (nonEnemyChromaticTotal > 0 &&
          selectedNonEnemyChromatic >= Math.floor(nonEnemyChromaticTotal * 0.8)));

    if (isFullApplication) {
      setActiveRecipeTracker((prev) => ({
        ...prev,
        mode: "single",
        masterColor,
        preserveIntensity,
        ignoreGrayscale,
      }));
    } else if (isEnemyOnlyApplication) {
      setActiveRecipeTracker((prev) => ({
        ...prev,
        enemyColor: masterColor,
      }));
    }

    // Apply to current active slot
    const newParams = colorParams.map((p) => {
      if (selectedParams.has(p.id)) {
        return {
          ...p,
          rgba: applyColorToParam(p.rgba, newRgba, {
            preserveIntensity,
            ignoreGrayscale,
            originalRgba: p.originalRgba,
          }),
        };
      }
      return p;
    });
    recordHistory(newParams);

    // If Sync All is checked, also update all other slots in memory
    if (isBatchMode && applyToAllBatch && batchSlots.length > 1) {
      setBatchSlots((prev) =>
        prev.map((s) => {
          if (s.slotId === activeSlotId) return s;
          const updated = s.colorParams.map((p) => ({
            ...p,
            rgba: applyColorToParam(p.rgba, newRgba, {
              preserveIntensity,
              ignoreGrayscale,
              originalRgba: p.originalRgba,
            }),
          }));
          return {
            ...s,
            colorParams: updated,
            recipe: {
              mode: "single",
              masterColor,
              preserveIntensity,
              ignoreGrayscale,
              brightnessMultiplier,
              opacityValue,
              hueShift: hueShiftValue,
            },
          };
        }),
      );
      debug.addLog(`✓ Synced single color across all ${batchSlots.length} slots`);
    }
  }, [
    selectedParams,
    masterColor,
    colorParams,
    recordHistory,
    preserveIntensity,
    ignoreGrayscale,
    isBatchMode,
    applyToAllBatch,
    batchSlots.length,
    activeSlotId,
    debug,
    brightnessMultiplier,
    opacityValue,
    hueShiftValue,
  ]);

  const applyHueShift = useCallback(() => {
    if (selectedParams.size === 0) {
      alert("No parameters selected.");
      return;
    }

    setActiveRecipeTracker((prev) => ({
      ...prev,
      hueShift: (prev.hueShift || 0) + hueShiftValue,
      ignoreGrayscale,
    }));

    const newParams = colorParams.map((p) => {
      if (selectedParams.has(p.id))
        return { ...p, rgba: applyHueShiftToRgba(p.rgba, hueShiftValue, ignoreGrayscale) };
      return p;
    });
    recordHistory(newParams);
    setHueShiftValue(0);

    if (isBatchMode && applyToAllBatch && batchSlots.length > 1) {
      setBatchSlots((prev) =>
        prev.map((s) => {
          if (s.slotId === activeSlotId) return s;
          const updated = s.colorParams.map((p) => ({
            ...p,
            rgba: applyHueShiftToRgba(p.rgba, hueShiftValue, ignoreGrayscale),
          }));
          return {
            ...s,
            colorParams: updated,
            recipe: s.recipe
              ? { ...s.recipe, hueShift: (s.recipe.hueShift || 0) + hueShiftValue }
              : undefined,
          };
        }),
      );
      debug.addLog(`✓ Synced hue shift across all ${batchSlots.length} slots`);
    }
  }, [
    selectedParams,
    colorParams,
    hueShiftValue,
    ignoreGrayscale,
    recordHistory,
    isBatchMode,
    applyToAllBatch,
    batchSlots.length,
    activeSlotId,
    debug,
  ]);

  const applyShuffle = useCallback(() => {
    if (selectedParams.size === 0) {
      alert("No parameters selected.");
      return;
    }

    const selectedList = colorParams.filter((p) => selectedParams.has(p.id));
    const isEnemyOnlySelection =
      selectedList.length > 0 && selectedList.every((p) => isEnemyParameter(p));
    if (!isEnemyOnlySelection) {
      setActiveRecipeTracker((prev) => ({
        ...prev,
        mode: isProceduralShuffle ? "procedural" : "shuffle",
        shufflePalette: [...shuffleColors],
        proceduralJitter: isProceduralShuffle ? proceduralJitter : undefined,
        preserveIntensity,
        ignoreGrayscale,
      }));
    }

    if (isProceduralShuffle) {
      const generatedColors = generateProceduralColors(
        shuffleColors,
        selectedList.length,
        proceduralJitter,
      );
      let colorIdx = 0;
      const newParams = colorParams.map((p) => {
        if (selectedParams.has(p.id)) {
          const hex = generatedColors[colorIdx++];
          return {
            ...p,
            rgba: applyColorToParam(p.rgba, hexToRgba(hex), {
              preserveIntensity,
              ignoreGrayscale,
              originalRgba: p.originalRgba,
            }),
          };
        }
        return p;
      });
      recordHistory(newParams);
      debug.addLog(`✓ Applied procedural shuffle (${selectedList.length} unique colors)`);
    } else {
      const paramsByName: Record<string, ColorParam[]> = {};
      selectedList.forEach((p) => {
        if (!paramsByName[p.paramName]) paramsByName[p.paramName] = [];
        paramsByName[p.paramName].push(p);
      });
      const paramToColorMap: Record<string, string> = {};
      Object.entries(paramsByName).forEach(([, params]) => {
        const startIndex = Math.floor(Math.random() * shuffleColors.length);
        params.forEach((param, index) => {
          paramToColorMap[param.id] = shuffleColors[(startIndex + index) % shuffleColors.length];
        });
      });
      const newParams = colorParams.map((p) => {
        if (selectedParams.has(p.id)) {
          const newColorHex = paramToColorMap[p.id];
          if (newColorHex) {
            return {
              ...p,
              rgba: applyColorToParam(p.rgba, hexToRgba(newColorHex), {
                preserveIntensity,
                ignoreGrayscale,
                originalRgba: p.originalRgba,
              }),
            };
          }
        }
        return p;
      });
      recordHistory(newParams);
    }
  }, [
    selectedParams,
    isProceduralShuffle,
    colorParams,
    shuffleColors,
    proceduralJitter,
    preserveIntensity,
    ignoreGrayscale,
    recordHistory,
    debug,
  ]);

  const applyBrightnessMultiplier = useCallback(() => {
    if (selectedParams.size === 0) {
      alert("No parameters selected.");
      return;
    }

    setActiveRecipeTracker((prev) => ({
      ...prev,
      brightnessMultiplier: (prev.brightnessMultiplier || 1.0) * brightnessMultiplier,
    }));

    const newParams = colorParams.map((p) => {
      if (selectedParams.has(p.id)) {
        return {
          ...p,
          rgba: {
            ...p.rgba,
            R: Math.min(100, Math.max(0, p.rgba.R * brightnessMultiplier)),
            G: Math.min(100, Math.max(0, p.rgba.G * brightnessMultiplier)),
            B: Math.min(100, Math.max(0, p.rgba.B * brightnessMultiplier)),
          },
        };
      }
      return p;
    });
    recordHistory(newParams);
    setBrightnessMultiplier(1.0);
  }, [selectedParams, colorParams, brightnessMultiplier, recordHistory]);

  const applyOpacity = useCallback(() => {
    if (selectedParams.size === 0) {
      alert("No parameters selected.");
      return;
    }

    setActiveRecipeTracker((prev) => ({
      ...prev,
      opacityValue,
    }));

    const newParams = colorParams.map((p) => {
      if (selectedParams.has(p.id)) {
        return {
          ...p,
          rgba: { ...p.rgba, A: Math.min(1.0, Math.max(0.0, opacityValue)) },
        };
      }
      return p;
    });
    recordHistory(newParams);
    setOpacityValue(1.0);
  }, [selectedParams, colorParams, opacityValue, recordHistory]);

  const handleResetSelected = useCallback(() => {
    if (selectedParams.size === 0) {
      alert("No parameters selected.");
      return;
    }
    const originalParams = getOriginalParams();
    if (originalParams.length === 0) return;
    let updatedCount = 0;
    const newParams = colorParams.map((p) => {
      if (selectedParams.has(p.id)) {
        const originalP = originalParams.find((op) => op.id === p.id);
        if (
          originalP &&
          (originalP.rgba.R !== p.rgba.R ||
            originalP.rgba.G !== p.rgba.G ||
            originalP.rgba.B !== p.rgba.B ||
            originalP.rgba.A !== p.rgba.A)
        ) {
          updatedCount++;
          return { ...p, rgba: { ...originalP.rgba } };
        }
      }
      return p;
    });
    if (updatedCount > 0) {
      recordHistory(newParams);
      debug.addLog(`Reset ${updatedCount} parameters to original values`);
    }
  }, [selectedParams, getOriginalParams, colorParams, recordHistory, debug]);

  // === FILTERING & TABLE DISPLAY ===
  const baseFilteredParams = useMemo(() => {
    let sortableParams = [...colorParams];
    if (sortConfig.key !== null && sortConfig.direction !== "none") {
      sortableParams.sort((a, b) => {
        if (sortConfig.key === "color") {
          const [hA, sA, lA] = rgbToHsl(a.rgba.R, a.rgba.G, a.rgba.B);
          const [hB, sB, lB] = rgbToHsl(b.rgba.R, b.rgba.G, b.rgba.B);
          return hA !== hB ? hA - hB : sA !== sB ? sA - sB : lA - lB;
        }
        if (sortConfig.key === "path") return a.relativePath.localeCompare(b.relativePath);
        if (sortConfig.key === "paramName") return a.paramName.localeCompare(b.paramName);
        return 0;
      });
      if (sortConfig.direction === "descending") sortableParams.reverse();
    }
    let params = sortableParams;
    if (folders.length > 0) {
      params = params.filter((p) => {
        const lastSlash = p.relativePath.lastIndexOf("/");
        const folder = lastSlash > 0 ? p.relativePath.substring(0, lastSlash) : "/";
        return selectedFolders.has(folder);
      });
    }
    if (!showGrayscale)
      params = params.filter((p) => p.rgba.R !== p.rgba.G || p.rgba.G !== p.rgba.B);
    if (!showColor) params = params.filter((p) => p.rgba.R === p.rgba.G && p.rgba.G === p.rgba.B);
    if (!showEnemy)
      params = params.filter(
        (p) =>
          !p.paramName.toLowerCase().includes("enemy") &&
          !p.fileName.toLowerCase().includes("enemy") &&
          !p.relativePath.toLowerCase().includes("enemy"),
      );
    if (searchTerm) {
      const terms = searchTerm
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      const positiveTerms = terms.filter((t) => !t.startsWith("-"));
      const negativeTerms = terms
        .filter((t) => t.startsWith("-"))
        .map((t) => t.slice(1).trim())
        .filter(Boolean);
      params = params.filter((p) => {
        const match = (t: string) =>
          p.paramName.toLowerCase().includes(t.toLowerCase()) ||
          p.relativePath.toLowerCase().includes(t.toLowerCase());
        const matchesPos = positiveTerms.length === 0 || positiveTerms.some(match);
        const matchesNeg = negativeTerms.some(match);
        return matchesPos && !matchesNeg;
      });
    }
    return params;
  }, [
    colorParams,
    searchTerm,
    showGrayscale,
    showColor,
    showEnemy,
    selectedFolders,
    folders,
    sortConfig,
  ]);

  const filteredParams = useMemo(() => {
    let params = [...baseFilteredParams];
    if (hueRange[0] !== 0 || hueRange[1] !== 360) {
      params = params.filter((p) => {
        const [h, s] = rgbToHsl(p.rgba.R, p.rgba.G, p.rgba.B);
        if (s < 0.05) return true;
        const hueDeg = h * 360;
        return hueDeg >= hueRange[0] && hueDeg <= hueRange[1];
      });
    }
    if (lumaRange[0] !== 0 || lumaRange[1] !== 100) {
      params = params.filter((p) => {
        const [_, __, l] = rgbToHsl(p.rgba.R, p.rgba.G, p.rgba.B);
        const lumaPct = l * 100;
        return lumaPct >= lumaRange[0] && lumaPct <= lumaRange[1];
      });
    }
    return params;
  }, [baseFilteredParams, hueRange, lumaRange]);

  const paramIndexById = useMemo(() => {
    const map = new Map<string, number>();
    filteredParams.forEach((p, i) => map.set(p.id, i));
    return map;
  }, [filteredParams]);

  const handleSelectionChange = useCallback(
    (id: string) => {
      const index = paramIndexById.get(id);
      if (index === undefined) return;
      setSelectedParams((prev) => {
        const next = new Set(prev);
        if ((keyboard.shiftKey || keyboard.altKey) && lastSelectedIndex !== null) {
          const start = Math.min(lastSelectedIndex, index);
          const end = Math.max(lastSelectedIndex, index);
          for (let i = start; i <= end; i++) {
            const currentId = filteredParams[i].id;
            if (keyboard.altKey) next.delete(currentId);
            else next.add(currentId);
          }
        } else {
          if (next.has(id)) next.delete(id);
          else next.add(id);
        }
        return next;
      });
      setLastSelectedIndex(index);
    },
    [filteredParams, paramIndexById, keyboard.shiftKey, keyboard.altKey, lastSelectedIndex],
  );

  const filteredAssetCount = useMemo(
    () => new Set(filteredParams.map((p) => p.relativePath)).size,
    [filteredParams],
  );

  const handleSelectAll = useCallback(() => {
    if (selectedParams.size === filteredParams.length) setSelectedParams(new Set());
    else setSelectedParams(new Set(filteredParams.map((p) => p.id)));
  }, [selectedParams.size, filteredParams]);

  useEffect(() => {
    selectAllRef.current = handleSelectAll;
  }, [handleSelectAll]);

  // === INSTANT TAB SWITCHING (0 SECONDS LAG, ZERO RE-EXTRACTION) ===
  const handleSwitchSlot = useCallback(
    (targetSlotId: string) => {
      if (targetSlotId === activeSlotId) return;

      const currentRecipe = compileCurrentRecipe();

      // 1. Commit active edits into batchSlots
      setBatchSlots((prev) =>
        prev.map((s) => {
          if (s.slotId === activeSlotId) {
            return {
              ...s,
              colorParams: [...colorParams],
              originalFiles: { ...originalFiles },
              uassetSourceMap: { ...uassetSourceMap },
              selectedParams: new Set(selectedParams),
              customLabel: sessionName,
              recipe: currentRecipe,
            };
          }
          return s;
        }),
      );

      // 2. Load target slot from memory
      const target = batchSlots.find((s) => s.slotId === targetSlotId);
      if (!target) return;

      setActiveSlotId(targetSlotId);
      setCurrentHeroId(target.heroId);
      setCurrentHeroName(target.heroName);
      setActiveCacheScope(
        target.cacheScope || (target.koMode ? `ko:${target.heroId}` : `vfx:${target.heroId}`),
      );
      setSessionName(target.customLabel);
      setOriginalFiles(target.originalFiles || {});
      setUassetSourceMap(target.uassetSourceMap);
      setInitialHistory(target.colorParams);
      setSelectedParams(new Set(target.selectedParams));

      if (target.recipe) {
        setActiveRecipeTracker(target.recipe);
        if (target.recipe.masterColor) setMasterColor(target.recipe.masterColor);
        if (target.recipe.shufflePalette) setShuffleColors([...target.recipe.shufflePalette]);
        if (target.recipe.mode === "procedural") setIsProceduralShuffle(true);
        else if (target.recipe.mode === "shuffle") setIsProceduralShuffle(false);
        if (target.recipe.preserveIntensity !== undefined)
          setPreserveIntensity(target.recipe.preserveIntensity);
        if (target.recipe.ignoreGrayscale !== undefined)
          setIgnoreGrayscale(target.recipe.ignoreGrayscale);
        if (target.recipe.proceduralJitter !== undefined)
          setProceduralJitter(target.recipe.proceduralJitter);
      } else {
        setActiveRecipeTracker({});
      }

      const uniqueFolders = [
        ...new Set(
          target.colorParams.map((p) => {
            const lastSlash = p.relativePath.lastIndexOf("/");
            return lastSlash > 0 ? p.relativePath.substring(0, lastSlash) : "/";
          }),
        ),
      ];
      setFolders(uniqueFolders.sort());
      setSelectedFolders(new Set(uniqueFolders));
    },
    [
      activeSlotId,
      batchSlots,
      colorParams,
      originalFiles,
      uassetSourceMap,
      selectedParams,
      sessionName,
      setInitialHistory,
      compileCurrentRecipe,
    ],
  );

  // === UP-FRONT BATCH EXTRACTION (RUNS ONCE FOR ALL QUEUED HEROES) ===
  const handleBatchLoadHeroes = useCallback(
    async (slots: QueuedPresetSlot[], koMode: boolean, forceRefresh = false) => {
      setShowHeroBrowser(false);
      setIsConverting(true);
      setIsBatchMode(true);
      setIsKoModeActive(koMode);

      try {
        // Find all distinct hero IDs in the queue
        const uniqueHeroIds = [...new Set(slots.map((s) => s.heroId))];
        tauri
          .logFrontendMessage(
            "INFO",
            `Starting batch extraction: ${uniqueHeroIds.length} heroes across ${slots.length} slots`,
          )
          .catch(() => {});
        debug.addLog(
          `Beginning up-front extraction for ${uniqueHeroIds.length} heroes across ${slots.length} slots...`,
        );

        const rawExtractedMap: Record<
          string,
          {
            srcMap: UassetSourceMap;
            params: ColorParam[];
            originalFiles: Record<string, any>;
            cacheScope: string;
          }
        > = {};

        for (let i = 0; i < uniqueHeroIds.length; i++) {
          const hId = uniqueHeroIds[i];
          setConversionProgress({
            current: i + 1,
            total: uniqueHeroIds.length,
            fileName: `Extracting & converting Hero ${hId} [${i + 1}/${uniqueHeroIds.length}]...`,
          });

          const data = await fetchHeroVfxData(hId, koMode, forceRefresh);
          rawExtractedMap[hId] = data;

          // Yield to the V8 event loop between heroes to let garbage collection reclaim memory
          await new Promise((resolve) => setTimeout(resolve, 60));
        }

        // Initialize each slot with its own isolated memory copy
        const preparedSlots: HeroSlotWorkspace[] = [];
        for (const slot of slots) {
          const raw = rawExtractedMap[slot.heroId];
          if (!raw) continue;

          // Deep-clone raw params for complete memory isolation
          const slotParams: ColorParam[] = structuredClone(raw.params);

          // Determine effective recipe
          let effectiveRecipe: RvfxpRecipe | undefined = slot.recipe;
          if (slot.sessionData && slot.sessionData.length > 0) {
            const inferred = inferRecipeFromLegacySession(slot.sessionData);
            if (!effectiveRecipe) {
              effectiveRecipe = inferred;
            } else if (!effectiveRecipe.enemyColor && inferred.enemyColor) {
              effectiveRecipe = { ...effectiveRecipe, enemyColor: inferred.enemyColor };
            }
          }

          // Apply recipe math if present
          if (effectiveRecipe) {
            applyRecipeToParams(slotParams, effectiveRecipe);
          }

          // Apply explicit sessionData overrides if provided (strictly separating enemy vs non-enemy
          // for BOTH exact path and filename fallbacks so enemy red can never bleed onto friendly params)
          if (slot.sessionData && slot.sessionData.length > 0) {
            const friendlyExactMap = new Map<string, RGBA>();
            const enemyExactMap = new Map<string, RGBA>();
            const friendlyFileMap = new Map<string, RGBA>();
            const enemyFileMap = new Map<string, RGBA>();
            for (const e of slot.sessionData) {
              if (e.rgba) {
                const eKey = `${normalizePath(e.relativePath)}::${e.paramName}`;
                const fKey = `${getFileName(e.relativePath)
                  .toLowerCase()
                  .replace(/\.json$/i, "")
                  .replace(/\.uasset$/i, "")}::${e.paramName}`;
                if (isEnemyParameter(e)) {
                  enemyExactMap.set(eKey, e.rgba);
                  enemyFileMap.set(fKey, e.rgba);
                } else {
                  friendlyExactMap.set(eKey, e.rgba);
                  friendlyFileMap.set(fKey, e.rgba);
                }
              }
            }
            for (const param of slotParams) {
              const exactKey = `${normalizePath(param.relativePath)}::${param.paramName}`;
              const fileKey = `${getFileName(param.relativePath)
                .toLowerCase()
                .replace(/\.json$/i, "")
                .replace(/\.uasset$/i, "")}::${param.paramName}`;
              const paramIsEnemy = isEnemyParameter(param);
              const matchRgba = paramIsEnemy
                ? enemyExactMap.get(exactKey) || enemyFileMap.get(fileKey)
                : friendlyExactMap.get(exactKey) || friendlyFileMap.get(fileKey);
              if (matchRgba) {
                param.rgba = {
                  R: matchRgba.R ?? param.rgba.R,
                  G: matchRgba.G ?? param.rgba.G,
                  B: matchRgba.B ?? param.rgba.B,
                  A: matchRgba.A ?? param.rgba.A,
                };
              }
            }
          }

          const cleanLabel = formatCustomLabel(slot.customLabel, slot.heroName);

          preparedSlots.push({
            slotId: slot.slotId,
            heroId: slot.heroId,
            heroName: slot.heroName,
            customLabel: cleanLabel,
            bundleGroup: slot.bundleGroup,
            koMode,
            cacheScope: raw.cacheScope,
            colorParams: slotParams,
            originalFiles: {},
            uassetSourceMap: { ...raw.srcMap },
            selectedParams: new Set(slotParams.map((p) => p.id)),
            recipe: effectiveRecipe,
          });
        }

        setBatchSlots(preparedSlots);

        // Mount slot #1 immediately into the workspace
        if (preparedSlots.length > 0) {
          const first = preparedSlots[0];
          setActiveSlotId(first.slotId);
          setCurrentHeroId(first.heroId);
          setCurrentHeroName(first.heroName);
          setActiveCacheScope(
            first.cacheScope || (first.koMode ? `ko:${first.heroId}` : `vfx:${first.heroId}`),
          );
          setSessionName(first.customLabel);
          setOriginalFiles(first.originalFiles || {});
          setUassetSourceMap(first.uassetSourceMap);
          setInitialHistory(first.colorParams);
          setSelectedParams(new Set(first.selectedParams));

          if (first.recipe) {
            setActiveRecipeTracker(first.recipe);
            if (first.recipe.masterColor) setMasterColor(first.recipe.masterColor);
            if (first.recipe.shufflePalette) setShuffleColors([...first.recipe.shufflePalette]);
            if (first.recipe.mode === "procedural") setIsProceduralShuffle(true);
            else if (first.recipe.mode === "shuffle") setIsProceduralShuffle(false);
            if (first.recipe.preserveIntensity !== undefined)
              setPreserveIntensity(first.recipe.preserveIntensity);
            if (first.recipe.ignoreGrayscale !== undefined)
              setIgnoreGrayscale(first.recipe.ignoreGrayscale);
            if (first.recipe.proceduralJitter !== undefined)
              setProceduralJitter(first.recipe.proceduralJitter);
          } else {
            setActiveRecipeTracker({});
          }

          const uniqueFolders = [
            ...new Set(
              first.colorParams.map((p) => {
                const lastSlash = p.relativePath.lastIndexOf("/");
                return lastSlash > 0 ? p.relativePath.substring(0, lastSlash) : "/";
              }),
            ),
          ];
          setFolders(uniqueFolders.sort());
          setSelectedFolders(new Set(uniqueFolders));
        }

        debug.addLog(
          `✓ Batch ready! All ${preparedSlots.length} slots loaded into memory with individual recolors applied.`,
        );
      } catch (err: any) {
        alert(`Batch preparation error: ${err.message || err}`);
      } finally {
        setIsConverting(false);
        setConversionProgress({ current: 0, total: 0, fileName: "" });
      }
    },
    [debug, fetchHeroVfxData, setInitialHistory],
  );

  // === SINGLE HERO SELECT (NON-BATCH) ===
  const handleHeroSelect = useCallback(
    async (heroId: string, heroName: string, koMode = false, forceRefresh = false) => {
      setShowHeroBrowser(false);
      setIsConverting(true);
      setIsBatchMode(false);
      setBatchSlots([]);
      setActiveSlotId(null);

      setCurrentHeroId(heroId);
      setCurrentHeroName(heroName);
      setIsKoModeActive(koMode);

      try {
        const data = await fetchHeroVfxData(heroId, koMode, forceRefresh);
        const cleanName = koMode
          ? `${heroName.replace(/\s+/g, "_")}_KO`
          : `${heroName.replace(/\s+/g, "_")}_VFX`;
        setActiveCacheScope(data.cacheScope);
        setSessionName(cleanName);
        setOriginalFiles(data.originalFiles);
        setUassetSourceMap(data.srcMap);
        setInitialHistory(data.params);
        setSelectedParams(new Set(data.params.map((p) => p.id)));
        setActiveRecipeTracker({});

        const uniqueFolders = [
          ...new Set(
            data.params.map((p) => {
              const lastSlash = p.relativePath.lastIndexOf("/");
              return lastSlash > 0 ? p.relativePath.substring(0, lastSlash) : "/";
            }),
          ),
        ];
        setFolders(uniqueFolders.sort());
        setSelectedFolders(new Set(uniqueFolders));

        debug.addLog(`Loaded ${data.params.length} parameters for ${heroName}`);
      } catch (err: any) {
        alert(`Failed to load ${heroName}: ${err.message || err}`);
      } finally {
        setIsConverting(false);
        setConversionProgress({ current: 0, total: 0, fileName: "" });
      }
    },
    [debug, fetchHeroVfxData, setInitialHistory],
  );

  // === SAVE SINGLE & BATCH MOD EXPORT HANDLERS ===
  const handleTriggerSave = useCallback(() => {
    const uassetKeys = Object.keys(uassetSourceMap);
    if (uassetKeys.length === 0) {
      alert("No files loaded.");
      return;
    }
    setSaveModalIsBatch(false);
    setShowSaveModModal(true);
  }, [uassetSourceMap]);

  const handleTriggerBatchSave = useCallback(() => {
    if (batchSlots.length === 0) return;
    setSaveModalIsBatch(true);
    setShowSaveModModal(true);
  }, [batchSlots.length]);

  const handleConfirmSaveMod = useCallback(
    async (options: ExportMatrixOptions) => {
      try {
        const outputPath = (await tauri.openDialog({
          directory: true,
          multiple: false,
          title: saveModalIsBatch
            ? "Select Destination Folder for Mod Outputs (e.g. Done/)"
            : "Select Destination Folder (e.g. Done/)",
        })) as string;
        if (!outputPath) return;

        setIsConverting(true);

        if (!saveModalIsBatch) {
          // ===== SINGLE HERO SAVE =====
          const slotConfig = options.slots[0];
          const cleanModFolder = (slotConfig?.customLabel || sessionName)
            .replace(/\.rvfxp$/i, "")
            .replace(/\s+/g, "_");
          const uassetKeys = Object.keys(uassetSourceMap);
          if (uassetKeys.length === 0) {
            alert("No files loaded.");
            return;
          }

          // Group color params by relativePath for streaming on-demand file patching
          const paramsByFile = new Map<string, ColorParam[]>();
          for (const p of colorParams) {
            let list = paramsByFile.get(p.relativePath);
            if (!list) {
              list = [];
              paramsByFile.set(p.relativePath, list);
            }
            list.push(p);
          }

          const fileKeys = new Set<string>([
            ...paramsByFile.keys(),
            ...Object.keys(originalFiles || {}),
          ]);

          const isFastScoped =
            activeCacheScope !== "disk" && Object.keys(originalFiles || {}).length === 0;
          const fastAssets: tauri.AssetPatchPayload[] = [];
          const jsonPathsForConversion: string[] = [];
          const editedTempFiles: string[] = [];
          const jsonDumpDir = options.exportJson ? `${outputPath}/${cleanModFolder}/JSON` : null;
          let jsonDumpFailedCount = 0;

          if (isFastScoped) {
            for (const [keyPath, paramsForThisFile] of paramsByFile.entries()) {
              const sourceInfo = uassetSourceMap[keyPath];
              fastAssets.push({
                relativePath: keyPath,
                cacheKey: sourceInfo?.cacheKey || sourceInfo?.uassetPath || null,
                sourceUasset: null,
                edits: paramsForThisFile.map((p) => ({ path: p.path, rgba: p.rgba })),
              });
            }
          } else {
            for (const keyPath of fileKeys) {
              const sourceInfo = uassetSourceMap[keyPath];
              if (!sourceInfo?.jsonPath) continue;

              try {
                let fileJson: any = null;
                if (originalFiles && originalFiles[keyPath]) {
                  fileJson = structuredClone(originalFiles[keyPath]);
                } else {
                  const content = await tauri.readTextFile(sourceInfo.jsonPath);
                  fileJson = JSON.parse(content);
                }

                const paramsForThisFile = paramsByFile.get(keyPath);
                if (paramsForThisFile) {
                  for (const p of paramsForThisFile) {
                    setNestedValue(fileJson, p.path, p.rgba);
                  }
                }

                // 1. JSON Dumps if requested (isolated try/catch so optional dumps never block mod packaging)
                if (jsonDumpDir) {
                  try {
                    const outJsonPath = `${jsonDumpDir}/${keyPath.replace(/\.uasset$/i, ".json")}`;
                    const parentDir = outJsonPath.substring(
                      0,
                      Math.max(outJsonPath.lastIndexOf("/"), outJsonPath.lastIndexOf("\\")),
                    );
                    await tauri.createDirectory(parentDir);
                    await tauri.writeTextFile(outJsonPath, JSON.stringify(fileJson, null, 2));
                  } catch (dumpErr) {
                    jsonDumpFailedCount++;
                    if (jsonDumpFailedCount === 1) {
                      debug.addLog(`⚠ Failed writing JSON dump for ${keyPath}: ${dumpErr}`);
                    }
                  }
                }

                // 2. Write patched JSON to a temporary .edited file (preserve vanilla cached sourceInfo.jsonPath!)
                const editedPath = `${sourceInfo.jsonPath}.edited`;
                await tauri.writeTextFile(editedPath, JSON.stringify(fileJson));
                editedTempFiles.push(editedPath);

                const outRelPath = options.pakReady
                  ? getPakReadyRelativePath(keyPath, cleanModFolder)
                  : `${cleanModFolder}/${keyPath.replace(/\.json$/i, ".uasset")}`;
                jsonPathsForConversion.push(`${editedPath},${outRelPath}`);
              } catch (e) {
                debug.addLog(`⚠ Failed staging ${keyPath}: ${e}`);
              }
            }
          }

          // 3. Write Recipe .rvfxp Preset if requested
          const currentRecipe = compileCurrentRecipe();
          if (options.exportRvfxpPreset) {
            const sessionData: SessionEntry[] = colorParams.map((p) => ({
              relativePath: p.relativePath.replace(/\.json$/i, ""),
              paramName: p.paramName,
              rgba: p.rgba,
            }));
            const presetV2: RvfxpPresetV2 = {
              version: 2,
              generator: "RivalsVFXEditor",
              timestamp: new Date().toISOString(),
              recipe: currentRecipe,
              slots: [
                {
                  slotId: activeSlotId || "slot_active",
                  heroId: currentHeroId || "unknown",
                  heroName: currentHeroName || "Unknown Hero",
                  customLabel: cleanModFolder,
                },
              ],
              savedParameters: sessionData,
            };
            const presetPath = `${outputPath}/${cleanModFolder}.rvfxp`;
            await tauri.writeTextFile(presetPath, JSON.stringify(presetV2, null, 2));
            debug.addLog(`✓ Exported recipe preset to ${presetPath}`);
          }

          const hasStagedWork = isFastScoped
            ? fastAssets.length > 0
            : jsonPathsForConversion.length > 0;
          if ((options.exportRawUassets || options.exportIoStore) && !hasStagedWork) {
            throw new Error(
              `No assets could be staged for ${cleanModFolder}. Check Console logs for details.`,
            );
          }

          try {
            if (isFastScoped) {
              if (options.exportRawUassets && fastAssets.length > 0) {
                await tauri.packageVfxModFast(
                  {
                    modName: cleanModFolder,
                    outputDir: outputPath,
                    cacheScope: activeCacheScope,
                    targetFormat: "raw_uassets",
                    compress: false,
                    createZip: false,
                    pakReady: options.pakReady,
                    exportJsonDumps: options.exportJson && !options.exportIoStore,
                    assets: fastAssets,
                  },
                  (ev) =>
                    setConversionProgress({
                      current: ev.current,
                      total: ev.total,
                      fileName: ev.message,
                    }),
                );
                debug.addLog(`✓ Exported raw loose UAssets for ${cleanModFolder}`);
              }
              if (options.exportIoStore && fastAssets.length > 0) {
                await tauri.packageVfxModFast(
                  {
                    modName: cleanModFolder,
                    outputDir: outputPath,
                    cacheScope: activeCacheScope,
                    targetFormat: "iostore",
                    compress: options.compressOodle,
                    createZip: options.exportZip,
                    pakReady: options.pakReady,
                    exportJsonDumps: options.exportJson,
                    assets: fastAssets,
                  },
                  (ev) =>
                    setConversionProgress({
                      current: ev.current,
                      total: ev.total,
                      fileName: ev.message,
                    }),
                );
                debug.addLog(`✓ Packaged IoStore mod for ${cleanModFolder} (Zero Double-JSON)`);
              }
            } else {
              // Legacy loose-file JSON staging fallback
              if (options.exportRawUassets && jsonPathsForConversion.length > 0) {
                await tauri.packageIostoreMod({
                  mod_name: cleanModFolder,
                  output_dir: outputPath,
                  json_paths: jsonPathsForConversion,
                  target_format: "raw_uassets",
                  compress: false,
                  create_zip: false,
                });
                debug.addLog(`✓ Exported raw loose UAssets for ${cleanModFolder}`);
              }
              if (options.exportIoStore && jsonPathsForConversion.length > 0) {
                await tauri.packageIostoreMod({
                  mod_name: cleanModFolder,
                  output_dir: outputPath,
                  json_paths: jsonPathsForConversion,
                  target_format: "iostore",
                  compress: options.compressOodle,
                  create_zip: options.exportZip,
                });
                debug.addLog(`✓ Packaged IoStore mod for ${cleanModFolder}`);
              }
            }
          } finally {
            if (editedTempFiles.length > 0) {
              await tauri.cleanupTempFiles(editedTempFiles).catch(() => {});
            }
          }

          setSaveStatus(`Saved ${cleanModFolder} successfully!`);
          await tauri.openFolder(outputPath);
        } else {
          // ===== BATCH SAVE WITH SELECTIVE MULTI-BUNDLE MATRIX =====
          const totalSlots = options.slots.length;
          const currentRecipe = compileCurrentRecipe();

          // Map to collect container files for each distinct bundle group: groupName -> filePaths[]
          const bundleGroupFiles: Record<string, string[]> = {};
          for (const sc of options.slots) {
            if (sc.exportMode === "bundle" && sc.bundleGroup.trim()) {
              const bg = sc.bundleGroup.trim();
              if (!bundleGroupFiles[bg]) bundleGroupFiles[bg] = [];
            }
          }

          for (let sIdx = 0; sIdx < totalSlots; sIdx++) {
            const slotConfig = options.slots[sIdx];
            const slot = batchSlots.find((s) => s.slotId === slotConfig.slotId) || batchSlots[sIdx];
            if (!slot) continue;

            const cleanModFolder = slotConfig.customLabel
              .replace(/\.rvfxp$/i, "")
              .replace(/\s+/g, "_");
            const isBundled = slotConfig.exportMode === "bundle" && !!slotConfig.bundleGroup.trim();
            const bundleName = isBundled ? slotConfig.bundleGroup.trim() : undefined;

            setConversionProgress({
              current: sIdx + 1,
              total: totalSlots,
              fileName: `[${sIdx + 1}/${totalSlots}] Packaging ${cleanModFolder}...`,
            });

            // Group color params by relativePath for streaming on-demand file patching
            const paramsByFile = new Map<string, ColorParam[]>();
            for (const p of slot.colorParams) {
              let list = paramsByFile.get(p.relativePath);
              if (!list) {
                list = [];
                paramsByFile.set(p.relativePath, list);
              }
              list.push(p);
            }

            const fileKeys = new Set<string>([
              ...paramsByFile.keys(),
              ...(slot.originalFiles ? Object.keys(slot.originalFiles) : []),
            ]);

            const slotScope =
              slot.cacheScope || (slot.koMode ? `ko:${slot.heroId}` : `vfx:${slot.heroId}`);
            const useFastBatch =
              Boolean(slotScope) && Object.keys(slot.originalFiles || {}).length === 0;
            const fastSlotAssets: tauri.AssetPatchPayload[] = [];
            const jsonPathsForConversion: string[] = [];
            const editedTempFiles: string[] = [];
            const jsonDumpDir = options.exportJson ? `${outputPath}/${cleanModFolder}/JSON` : null;
            let jsonDumpFailedCount = 0;

            if (useFastBatch) {
              for (const [keyPath, paramsForThisFile] of paramsByFile.entries()) {
                const sourceInfo = slot.uassetSourceMap[keyPath];
                fastSlotAssets.push({
                  relativePath: keyPath,
                  cacheKey: sourceInfo?.cacheKey || sourceInfo?.uassetPath || null,
                  sourceUasset: null,
                  edits: paramsForThisFile.map((p) => ({ path: p.path, rgba: p.rgba })),
                });
              }
            } else {
              for (const keyPath of fileKeys) {
                const sourceInfo = slot.uassetSourceMap[keyPath];
                if (!sourceInfo?.jsonPath) continue;

                try {
                  let fileJson: any = null;
                  if (slot.originalFiles && slot.originalFiles[keyPath]) {
                    fileJson = structuredClone(slot.originalFiles[keyPath]);
                  } else {
                    const content = await tauri.readTextFile(sourceInfo.jsonPath);
                    fileJson = JSON.parse(content);
                  }

                  const paramsForThisFile = paramsByFile.get(keyPath);
                  if (paramsForThisFile) {
                    for (const p of paramsForThisFile) {
                      setNestedValue(fileJson, p.path, p.rgba);
                    }
                  }

                  if (jsonDumpDir) {
                    try {
                      const outJsonPath = `${jsonDumpDir}/${keyPath.replace(/\.uasset$/i, ".json")}`;
                      const parentDir = outJsonPath.substring(
                        0,
                        Math.max(outJsonPath.lastIndexOf("/"), outJsonPath.lastIndexOf("\\")),
                      );
                      await tauri.createDirectory(parentDir);
                      await tauri.writeTextFile(outJsonPath, JSON.stringify(fileJson, null, 2));
                    } catch (dumpErr) {
                      jsonDumpFailedCount++;
                      if (jsonDumpFailedCount === 1) {
                        debug.addLog(`⚠ Failed writing JSON dump for ${keyPath}: ${dumpErr}`);
                      }
                    }
                  }

                  const editedPath = `${sourceInfo.jsonPath}.edited`;
                  await tauri.writeTextFile(editedPath, JSON.stringify(fileJson));
                  editedTempFiles.push(editedPath);

                  const outRelPath = options.pakReady
                    ? getPakReadyRelativePath(keyPath, cleanModFolder)
                    : `${cleanModFolder}/${keyPath.replace(/\.json$/i, ".uasset")}`;
                  jsonPathsForConversion.push(`${editedPath},${outRelPath}`);
                } catch (e) {
                  debug.addLog(`⚠ Failed staging ${keyPath} for ${cleanModFolder}: ${e}`);
                }
              }
            }

            // 3. Write Recipe .rvfxp Preset for this slot
            if (options.exportRvfxpPreset) {
              const slotRecipe =
                (slot.slotId === activeSlotId ? currentRecipe : slot.recipe) || currentRecipe;
              const slotSessionData: SessionEntry[] = slot.colorParams.map((p) => ({
                relativePath: p.relativePath.replace(/\.json$/i, ""),
                paramName: p.paramName,
                rgba: p.rgba,
              }));
              const slotPreset: RvfxpPresetV2 = {
                version: 2,
                generator: "RivalsVFXEditor",
                timestamp: new Date().toISOString(),
                recipe: slotRecipe,
                slots: [
                  {
                    slotId: slot.slotId,
                    heroId: slot.heroId,
                    heroName: slot.heroName,
                    customLabel: cleanModFolder,
                    bundleGroup: bundleName,
                  },
                ],
                savedParameters: slotSessionData,
              };
              const slotPresetPath = `${outputPath}/${cleanModFolder}.rvfxp`;
              await tauri.writeTextFile(slotPresetPath, JSON.stringify(slotPreset, null, 2));
            }

            const hasBatchWork = useFastBatch
              ? fastSlotAssets.length > 0
              : jsonPathsForConversion.length > 0;
            if ((options.exportRawUassets || options.exportIoStore) && !hasBatchWork) {
              debug.addLog(`❌ Skipping packaging for ${cleanModFolder}: 0 assets were staged.`);
              tauri
                .logFrontendMessage(
                  "ERROR",
                  `[Mod Packaging] 0 assets staged for '${cleanModFolder}' (${fileKeys.size} keys)`,
                )
                .catch(() => {});
            }

            try {
              if (useFastBatch) {
                if (options.exportRawUassets && fastSlotAssets.length > 0) {
                  await tauri.packageVfxModFast({
                    modName: cleanModFolder,
                    outputDir: outputPath,
                    cacheScope: slotScope,
                    targetFormat: "raw_uassets",
                    compress: false,
                    createZip: false,
                    pakReady: options.pakReady,
                    exportJsonDumps: options.exportJson && !options.exportIoStore,
                    assets: fastSlotAssets,
                  });
                }
                if (options.exportIoStore && fastSlotAssets.length > 0) {
                  const packRes = await tauri.packageVfxModFast({
                    modName: cleanModFolder,
                    outputDir: outputPath,
                    cacheScope: slotScope,
                    targetFormat: "iostore",
                    compress: options.compressOodle,
                    createZip: !isBundled && options.exportZip,
                    bundleName: bundleName || null,
                    pakReady: options.pakReady,
                    exportJsonDumps: options.exportJson,
                    assets: fastSlotAssets,
                  });

                  if (isBundled && bundleName) {
                    if (packRes.utocPath) bundleGroupFiles[bundleName].push(packRes.utocPath);
                    if (packRes.ucasPath) bundleGroupFiles[bundleName].push(packRes.ucasPath);
                    if (packRes.pakPath) bundleGroupFiles[bundleName].push(packRes.pakPath);
                  }
                }
              } else {
                if (options.exportRawUassets && jsonPathsForConversion.length > 0) {
                  await tauri.packageIostoreMod({
                    mod_name: cleanModFolder,
                    output_dir: outputPath,
                    json_paths: jsonPathsForConversion,
                    target_format: "raw_uassets",
                    compress: false,
                    create_zip: false,
                  });
                }
                if (options.exportIoStore && jsonPathsForConversion.length > 0) {
                  const packRes = await tauri.packageIostoreMod({
                    mod_name: cleanModFolder,
                    output_dir: outputPath,
                    json_paths: jsonPathsForConversion,
                    target_format: "iostore",
                    compress: options.compressOodle,
                    create_zip: !isBundled && options.exportZip,
                    bundle_name: bundleName || null,
                  });

                  if (isBundled && bundleName) {
                    if (packRes.utocPath) bundleGroupFiles[bundleName].push(packRes.utocPath);
                    if (packRes.ucasPath) bundleGroupFiles[bundleName].push(packRes.ucasPath);
                    if (packRes.pakPath) bundleGroupFiles[bundleName].push(packRes.pakPath);
                  }
                }
              }
            } finally {
              if (editedTempFiles.length > 0) {
                await tauri.cleanupTempFiles(editedTempFiles).catch(() => {});
              }
            }

            debug.addLog(
              `✓ Processed mod slot ${cleanModFolder} [${isBundled ? `Bundle: ${bundleName}` : "Solo"}]`,
            );
          }

          // 6. Build unified ZIP archives for each distinct bundle group
          if (options.exportZip) {
            for (const [bgName, containerFiles] of Object.entries(bundleGroupFiles)) {
              if (containerFiles.length > 0) {
                setConversionProgress({
                  current: totalSlots,
                  total: totalSlots,
                  fileName: `Building bundle archive: ${bgName}.zip (${containerFiles.length} files)...`,
                });
                await tauri.createBundleZip(bgName, outputPath, containerFiles);
                debug.addLog(
                  `✓ Created bundle archive: ${bgName}.zip with ${containerFiles.length} files`,
                );
              }
            }
          }

          // 7. Export unified multi-hero Project .rvfxp file preserving the entire workspace matrix
          if (options.exportRvfxpPreset) {
            const batchProjectPreset: RvfxpPresetV2 = {
              version: 2,
              generator: "RivalsVFXEditor",
              timestamp: new Date().toISOString(),
              recipe: currentRecipe,
              slots: options.slots.map((sc: ExportSlotConfig) => {
                const origSlot = batchSlots.find((s) => s.slotId === sc.slotId);
                const slotParams = origSlot ? origSlot.colorParams : colorParams;
                const slotData: SessionEntry[] = slotParams.map((p) => ({
                  relativePath: p.relativePath.replace(/\.json$/i, ""),
                  paramName: p.paramName,
                  rgba: p.rgba,
                }));
                return {
                  slotId: sc.slotId,
                  heroId: sc.heroId,
                  heroName: sc.heroName,
                  customLabel: sc.customLabel,
                  bundleGroup: sc.exportMode === "bundle" ? sc.bundleGroup : undefined,
                  recipe: origSlot?.recipe || currentRecipe,
                  sessionData: slotData,
                };
              }),
              savedParameters: [],
            };
            const projectPresetPath = `${outputPath}/Batch_Project_${Date.now()}.rvfxp`;
            await tauri.writeTextFile(
              projectPresetPath,
              JSON.stringify(batchProjectPreset, null, 2),
            );
            debug.addLog(`✓ Exported workspace preset to ${projectPresetPath}`);
          }

          // Sync custom labels and bundle groups back into batchSlots in React state
          setBatchSlots((prev) =>
            prev.map((slot) => {
              const sc = options.slots.find((s: ExportSlotConfig) => s.slotId === slot.slotId);
              if (sc) {
                return {
                  ...slot,
                  customLabel: sc.customLabel,
                  bundleGroup: sc.exportMode === "bundle" ? sc.bundleGroup : undefined,
                };
              }
              return slot;
            }),
          );

          setSaveStatus(`All ${totalSlots} mod outputs packaged successfully!`);
          await tauri.openFolder(outputPath);
          debug.addLog(`✓ Batch mod packaging completed: ${totalSlots} mods in ${outputPath}`);
        }
      } catch (err: any) {
        alert(`Save error: ${err.message || err}`);
      } finally {
        setIsConverting(false);
        setConversionProgress({ current: 0, total: 0, fileName: "" });
      }
    },
    [
      saveModalIsBatch,
      sessionName,
      uassetSourceMap,
      originalFiles,
      colorParams,
      activeSlotId,
      currentHeroId,
      currentHeroName,
      compileCurrentRecipe,
      batchSlots,
      debug,
    ],
  );

  // === SMART RVFXP IMPORT FLOW ===
  const handleImportSession = useCallback(async () => {
    try {
      const filePaths = await tauri.openDialog({
        title: "Import Project Preset (.rvfxp)",
        multiple: true,
        filters: [{ name: "RVFX Project", extensions: ["rvfxp", "json"] }],
      });
      if (!filePaths) return;
      const paths = Array.isArray(filePaths) ? filePaths : [filePaths as string];
      if (paths.length === 0) return;

      if (paths.length > 1) {
        debug.addLog(`Queueing ${paths.length} presets into batch slots...`);
        const queuedSlots: QueuedPresetSlot[] = [];
        const roster = await tauri.getHeroRoster(false).catch(() => ({ heroes: [] }));
        for (let i = 0; i < paths.length; i++) {
          try {
            const fp = paths[i];
            const content = await tauri.readTextFile(fp);
            const parsed = JSON.parse(content);
            let hId = "1011";
            let customLabel =
              fp
                .split(/[\\/]/)
                .pop()
                ?.replace(/\.rvfxp$/i, "") || `Mod_${i + 1}`;
            let parsedRecipe: RvfxpRecipe | undefined;
            let parsedSessionData: SessionEntry[] = [];

            if (parsed && parsed.version === 2) {
              const p2 = parsed as RvfxpPresetV2;
              parsedRecipe = p2.recipe;
              parsedSessionData = p2.savedParameters || [];
              if (p2.slots?.[0]) {
                hId = p2.slots[0].heroId;
                customLabel = p2.slots[0].customLabel || customLabel;
              }
            } else if (Array.isArray(parsed)) {
              parsedSessionData = parsed as SessionEntry[];
              for (const entry of parsedSessionData) {
                const m =
                  entry.relativePath.match(/(?:Characters|Custom)[\\/](\d{4})/i) ||
                  entry.relativePath.match(/^(\d{4})[\\/]/);
                if (m) {
                  hId = m[1];
                  break;
                }
              }
              parsedRecipe = inferRecipeFromLegacySession(parsedSessionData);
            }

            const hName =
              roster.heroes.find((h) => h.hero_id === hId)?.display_name || `Hero ${hId}`;
            queuedSlots.push({
              slotId: `slot_${Date.now()}_${i}`,
              heroId: hId,
              heroName: hName,
              customLabel,
              recipe: parsedRecipe,
              sessionData: parsedSessionData,
            });
          } catch (e: any) {
            debug.addLog(`Error parsing preset ${paths[i]}: ${e.message || e}`);
          }
        }
        if (queuedSlots.length > 0) {
          await handleBatchLoadHeroes(queuedSlots, false);
        }
        return;
      }

      // Single file import flow
      const filePath = paths[0];
      const content = await tauri.readTextFile(filePath);
      const parsed = JSON.parse(content);
      let sessionData: SessionEntry[] = [];
      let presetV2: RvfxpPresetV2 | null = null;
      if (parsed && parsed.version === 2) {
        presetV2 = parsed as RvfxpPresetV2;
        sessionData = parsed.savedParameters || [];
      } else if (Array.isArray(parsed)) {
        sessionData = parsed;
      } else {
        alert("Invalid project file format.");
        return;
      }

      // Check if this is a Master Workspace Profile
      if (
        presetV2 &&
        (presetV2.isWorkspaceProfile || (presetV2.slots && presetV2.slots.length > 1))
      ) {
        debug.addLog(`Importing Master Workspace Profile with ${presetV2.slots.length} slots...`);
        const roster = await tauri.getHeroRoster(false).catch(() => ({ heroes: [] }));
        const queuedSlots: QueuedPresetSlot[] = presetV2.slots.map((s, idx) => {
          const hName =
            s.heroName ||
            roster.heroes.find((h) => h.hero_id === s.heroId)?.display_name ||
            `Hero ${s.heroId}`;
          return {
            slotId: s.slotId || `slot_${Date.now()}_${idx}`,
            heroId: s.heroId,
            heroName: hName,
            customLabel: s.customLabel || `${hName}_VFX`,
            bundleGroup: s.bundleGroup,
            recipe: s.recipe || presetV2?.recipe,
            sessionData: s.sessionData || (idx === 0 ? presetV2?.savedParameters : undefined) || [],
          };
        });
        await handleBatchLoadHeroes(queuedSlots, false);
        return;
      }

      let detectedHeroId: string | null = null;
      if (presetV2 && presetV2.slots && presetV2.slots.length > 0) {
        detectedHeroId = presetV2.slots[0].heroId;
      } else {
        for (const entry of sessionData) {
          const m =
            entry.relativePath.match(/(?:Characters|Custom)[\\/](\d{4})/i) ||
            entry.relativePath.match(/^(\d{4})[\\/]/);
          if (m) {
            detectedHeroId = m[1];
            break;
          }
        }
      }

      let detectedHeroName: string | null = null;
      if (detectedHeroId) {
        try {
          const roster = await tauri.getHeroRoster(false);
          const hero = roster.heroes.find((h) => h.hero_id === detectedHeroId);
          if (hero) detectedHeroName = hero.display_name;
        } catch {}
      }

      setPendingRvfxp({
        filePath,
        presetV2,
        sessionData,
        detectedHeroId,
        detectedHeroName,
      });
      setShowRvfxpImport(true);
    } catch (err: any) {
      alert(`Failed to import session: ${err.message || err}`);
    }
  }, [debug, handleBatchLoadHeroes]);

  const applyRvfxpToLoadedParams = useCallback(
    (sessionData: SessionEntry[]) => {
      let updatedCount = 0;
      const friendlyEntries = sessionData.filter((e) => !isEnemyParameter(e));
      const enemyEntries = sessionData.filter((e) => isEnemyParameter(e));
      const newColorParams = colorParams.map((param) => {
        const pool = isEnemyParameter(param) ? enemyEntries : friendlyEntries;
        const paramNorm = normalizePath(param.relativePath);
        const paramFileName = getFileName(param.relativePath)
          .toLowerCase()
          .replace(/\.json$/i, "")
          .replace(/\.uasset$/i, "");
        let match = pool.find(
          (e) => normalizePath(e.relativePath) === paramNorm && e.paramName === param.paramName,
        );
        if (!match)
          match = pool.find(
            (e) =>
              pathsMatchSuffix(normalizePath(e.relativePath), paramNorm) &&
              e.paramName === param.paramName,
          );
        if (!match)
          match = pool.find(
            (e) =>
              getFileName(e.relativePath)
                .toLowerCase()
                .replace(/\.json$/i, "")
                .replace(/\.uasset$/i, "") === paramFileName && e.paramName === param.paramName,
          );
        if (match?.rgba) {
          updatedCount++;
          return {
            ...param,
            rgba: {
              R: match.rgba.R ?? param.rgba.R,
              G: match.rgba.G ?? param.rgba.G,
              B: match.rgba.B ?? param.rgba.B,
              A: match.rgba.A ?? param.rgba.A,
            },
          };
        }
        return param;
      });
      recordHistory(newColorParams);
      debug.addLog(`Updated ${updatedCount} parameters from .rvfxp`);
      alert(`Imported! ${updatedCount} parameters updated.`);
    },
    [colorParams, recordHistory, debug],
  );

  const handleApplyRvfxpCurrent = useCallback(() => {
    if (!pendingRvfxp) return;
    applyRvfxpToLoadedParams(pendingRvfxp.sessionData);
    setShowRvfxpImport(false);
    setPendingRvfxp(null);
  }, [pendingRvfxp, applyRvfxpToLoadedParams]);

  const handleApplyRecipeFresh = useCallback(
    async (recipeToApply?: RvfxpRecipe) => {
      if (!pendingRvfxp) return;
      const inferred =
        pendingRvfxp.sessionData.length > 0
          ? inferRecipeFromLegacySession(pendingRvfxp.sessionData)
          : undefined;
      let targetRecipe = recipeToApply || pendingRvfxp.presetV2?.recipe || inferred;
      if (targetRecipe && !targetRecipe.enemyColor && inferred?.enemyColor) {
        targetRecipe = { ...targetRecipe, enemyColor: inferred.enemyColor };
      }
      const targetHeroId = pendingRvfxp.detectedHeroId || currentHeroId;
      if (!targetHeroId) {
        alert("Could not determine hero for this preset.");
        return;
      }
      const targetHeroName = pendingRvfxp.detectedHeroName || targetHeroId || "Hero";

      setShowRvfxpImport(false);
      setIsConverting(true);

      try {
        debug.addLog(
          `Extracting fresh vanilla files (forceRefresh=true) for hero ${targetHeroId} to apply recipe...`,
        );
        const data = await fetchHeroVfxData(targetHeroId, false, true);

        if (targetRecipe) {
          applyRecipeToParams(data.params, targetRecipe);
          setActiveRecipeTracker(targetRecipe);
          if (targetRecipe.masterColor) setMasterColor(targetRecipe.masterColor);
          if (targetRecipe.shufflePalette) setShuffleColors([...targetRecipe.shufflePalette]);
          if (targetRecipe.mode === "procedural") setIsProceduralShuffle(true);
          else if (targetRecipe.mode === "shuffle") setIsProceduralShuffle(false);
          if (targetRecipe.preserveIntensity !== undefined)
            setPreserveIntensity(targetRecipe.preserveIntensity);
          if (targetRecipe.ignoreGrayscale !== undefined)
            setIgnoreGrayscale(targetRecipe.ignoreGrayscale);
          if (targetRecipe.proceduralJitter !== undefined)
            setProceduralJitter(targetRecipe.proceduralJitter);
        }

        // Apply saved overrides on top while strictly separating friendly vs enemy entries
        const overrides = pendingRvfxp.presetV2?.manualOverrides || pendingRvfxp.sessionData || [];
        if (overrides.length > 0) {
          const friendlyExact = new Map<string, RGBA>();
          const enemyExact = new Map<string, RGBA>();
          const friendlyFile = new Map<string, RGBA>();
          const enemyFile = new Map<string, RGBA>();
          for (const e of overrides) {
            if (!e.rgba) continue;
            const eKey = `${normalizePath(e.relativePath)}::${e.paramName}`;
            const fKey = `${getFileName(e.relativePath)
              .toLowerCase()
              .replace(/\.json$/i, "")
              .replace(/\.uasset$/i, "")}::${e.paramName}`;
            if (isEnemyParameter(e)) {
              enemyExact.set(eKey, e.rgba);
              enemyFile.set(fKey, e.rgba);
            } else {
              friendlyExact.set(eKey, e.rgba);
              friendlyFile.set(fKey, e.rgba);
            }
          }
          for (const param of data.params) {
            const eKey = `${normalizePath(param.relativePath)}::${param.paramName}`;
            const fKey = `${getFileName(param.relativePath)
              .toLowerCase()
              .replace(/\.json$/i, "")
              .replace(/\.uasset$/i, "")}::${param.paramName}`;
            const matchRgba = isEnemyParameter(param)
              ? enemyExact.get(eKey) || enemyFile.get(fKey)
              : friendlyExact.get(eKey) || friendlyFile.get(fKey);
            if (matchRgba) {
              param.rgba = {
                R: matchRgba.R ?? param.rgba.R,
                G: matchRgba.G ?? param.rgba.G,
                B: matchRgba.B ?? param.rgba.B,
                A: matchRgba.A ?? param.rgba.A,
              };
            }
          }
        }

        const cleanName = `${targetHeroName.replace(/\s+/g, "_")}_VFX`;
        setSessionName(cleanName);
        setCurrentHeroId(targetHeroId);
        setCurrentHeroName(targetHeroName);
        setOriginalFiles(data.originalFiles);
        setUassetSourceMap(data.srcMap);
        setInitialHistory(data.params);
        setSelectedParams(new Set(data.params.map((p) => p.id)));

        const uniqueFolders = [
          ...new Set(
            data.params.map((p) => {
              const lastSlash = p.relativePath.lastIndexOf("/");
              return lastSlash > 0 ? p.relativePath.substring(0, lastSlash) : "/";
            }),
          ),
        ];
        setFolders(uniqueFolders.sort());
        setSelectedFolders(new Set(uniqueFolders));

        setPendingRvfxp(null);
        debug.addLog(
          `✓ Fresh recipe applied to ${data.params.length} parameters for ${targetHeroName}!`,
        );
        alert(
          `Recipe applied successfully across ${data.params.length} fresh ${targetHeroName} assets!`,
        );
      } catch (err: any) {
        alert(`Failed to apply fresh recipe: ${err.message || err}`);
      } finally {
        setIsConverting(false);
        setConversionProgress({ current: 0, total: 0, fileName: "" });
      }
    },
    [pendingRvfxp, currentHeroId, debug, fetchHeroVfxData, setInitialHistory],
  );

  // === EXPORT CURRENT SESSION FILE (VERSION 2 RECIPE PRESET & MASTER WORKSPACE PROFILES) ===
  const handleExportSession = useCallback(
    async (exportAllSlots = false) => {
      const isWorkspace = exportAllSlots && isBatchMode && batchSlots.length > 1;

      let presetV2: RvfxpPresetV2;
      let defaultFileName: string;

      if (isWorkspace) {
        const activeRecipe = compileCurrentRecipe();
        const activeSessionData: SessionEntry[] = colorParams.map((p) => ({
          relativePath: p.relativePath.replace(/\.json$/i, ""),
          paramName: p.paramName,
          rgba: p.rgba,
        }));

        const exportSlots: RvfxpSlot[] = batchSlots.map((s) => {
          if (s.slotId === activeSlotId) {
            return {
              slotId: s.slotId,
              heroId: s.heroId,
              heroName: s.heroName,
              customLabel: sessionName,
              bundleGroup: s.bundleGroup,
              recipe: activeRecipe,
              sessionData: activeSessionData,
            };
          } else {
            const slotData: SessionEntry[] = s.colorParams.map((p) => ({
              relativePath: p.relativePath.replace(/\.json$/i, ""),
              paramName: p.paramName,
              rgba: p.rgba,
            }));
            return {
              slotId: s.slotId,
              heroId: s.heroId,
              heroName: s.heroName,
              customLabel: s.customLabel,
              bundleGroup: s.bundleGroup,
              recipe: s.recipe,
              sessionData: slotData,
            };
          }
        });

        defaultFileName = `${sessionName.replace(/\.rvfxp$/i, "").replace(/\s+/g, "_")}_MasterWorkspace.rvfxp`;
        presetV2 = {
          version: 2,
          generator: "RivalsVFXEditor",
          timestamp: new Date().toISOString(),
          isWorkspaceProfile: true,
          recipe: activeRecipe,
          slots: exportSlots,
          savedParameters: activeSessionData,
        };
      } else {
        if (selectedParams.size === 0) {
          alert("No parameters selected.");
          return;
        }
        const sessionData: SessionEntry[] = colorParams
          .filter((p) => selectedParams.has(p.id))
          .map((p) => ({
            relativePath: p.relativePath.replace(/\.json$/i, ""),
            paramName: p.paramName,
            rgba: p.rgba,
          }));

        const currentRecipe = compileCurrentRecipe();
        const cleanMod = sessionName.replace(/\.rvfxp$/i, "").replace(/\s+/g, "_");
        defaultFileName = sessionName.endsWith(".rvfxp") ? sessionName : `${sessionName}.rvfxp`;
        presetV2 = {
          version: 2,
          generator: "RivalsVFXEditor",
          timestamp: new Date().toISOString(),
          isWorkspaceProfile: false,
          recipe: currentRecipe,
          slots: [
            {
              slotId: activeSlotId || "slot_active",
              heroId: currentHeroId || "unknown",
              heroName: currentHeroName || "Unknown Hero",
              customLabel: cleanMod,
              recipe: currentRecipe,
              sessionData,
            },
          ],
          savedParameters: sessionData,
        };
      }

      try {
        const filePath = await tauri.saveDialog({
          title: isWorkspace
            ? "Export Master Workspace Profile (.rvfxp)"
            : "Export Project Preset (.rvfxp)",
          defaultPath: defaultFileName,
          filters: [{ name: "RVFX Project", extensions: ["rvfxp"] }],
        });
        if (!filePath) return;
        await tauri.writeTextFile(filePath as string, JSON.stringify(presetV2, null, 2));
        alert(
          isWorkspace
            ? `Master Workspace Profile exported (${presetV2.slots.length} heroes)!`
            : "Project preset exported successfully (Version 2)!",
        );
        debug.addLog(`✓ Exported preset to ${filePath}`);
      } catch (err: any) {
        alert(`Failed to export session: ${err.message || err}`);
      }
    },
    [
      isBatchMode,
      batchSlots,
      activeSlotId,
      colorParams,
      selectedParams,
      sessionName,
      currentHeroId,
      currentHeroName,
      compileCurrentRecipe,
      debug,
    ],
  );

  // === FULL RESET ===
  const handleReset = useCallback(() => {
    resetHistory();
    setOriginalFiles({});
    setSelectedParams(new Set());
    setSearchTerm("");
    setFolders([]);
    setSelectedFolders(new Set());
    setSessionName("YourProjectName");
    setCurrentHeroId(null);
    setCurrentHeroName(null);
    setBatchSlots([]);
    setIsBatchMode(false);
    setActiveSlotId(null);
    setMasterColor("#ffffff");
    setHueShiftValue(0);
    setShuffleColors(["#ccffff", "#88eeee", "#66dddd"]);
    setIsProceduralShuffle(false);
    setPreserveIntensity(true);
    setIgnoreGrayscale(true);
    setShowGrayscale(true);
    setOpacityValue(1.0);
    setUassetSourceMap({});
    setActiveRecipeTracker({});
  }, [resetHistory]);

  const handleBackToMenu = useCallback(() => {
    const hasEdits = historyIndex > 0;
    if (hasEdits) {
      if (!window.confirm("Discard current edits and return to the main menu?")) {
        return;
      }
    }
    handleReset();
    debug.addLog("Closed project, returned to main menu");
  }, [historyIndex, handleReset, debug]);

  // === GLOBAL FILE DROP HANDLING ===
  const handleFilesDropped = useCallback(
    async (filePaths: string[]) => {
      if (!filePaths || filePaths.length === 0) return;
      setIsDragging(false);

      const rvfxpFiles = filePaths.filter(
        (p) =>
          p.toLowerCase().endsWith(".rvfxp") ||
          (p.toLowerCase().endsWith(".json") && !p.toLowerCase().includes("materials")),
      );
      const uassetFiles = filePaths.filter((p) => p.toLowerCase().endsWith(".uasset"));
      const containerFiles = filePaths.filter(
        (p) =>
          p.toLowerCase().endsWith(".utoc") ||
          p.toLowerCase().endsWith(".pak") ||
          p.toLowerCase().endsWith(".ucas"),
      );

      if (containerFiles.length > 0) {
        setUpdaterInitialModPath(containerFiles[0]);
        setShowVfxUpdater(true);
        debug.addLog(`Opened VFX Updater for dropped container: ${containerFiles[0]}`);
        return;
      }

      if (rvfxpFiles.length === 1) {
        try {
          const filePath = rvfxpFiles[0];
          const content = await tauri.readTextFile(filePath);
          const parsed = JSON.parse(content);
          let presetV2: RvfxpPresetV2 | null = null;
          let sessionData: SessionEntry[] = [];
          if (parsed && parsed.version === 2) {
            presetV2 = parsed as RvfxpPresetV2;
            sessionData = parsed.savedParameters || [];
          } else if (Array.isArray(parsed)) {
            sessionData = parsed;
          }

          // Check if this single file is a Master Workspace Profile
          if (
            presetV2 &&
            (presetV2.isWorkspaceProfile || (presetV2.slots && presetV2.slots.length > 1))
          ) {
            debug.addLog(`Loading Master Workspace Profile with ${presetV2.slots.length} slots...`);
            const roster = await tauri.getHeroRoster(false).catch(() => ({ heroes: [] }));
            const queuedSlots: QueuedPresetSlot[] = presetV2.slots.map((s, idx) => {
              const hName =
                s.heroName ||
                roster.heroes.find((h) => h.hero_id === s.heroId)?.display_name ||
                `Hero ${s.heroId}`;
              return {
                slotId: s.slotId || `slot_${Date.now()}_${idx}`,
                heroId: s.heroId,
                heroName: hName,
                customLabel: s.customLabel || `${hName}_VFX`,
                bundleGroup: s.bundleGroup,
                recipe: s.recipe || presetV2?.recipe,
                sessionData:
                  s.sessionData || (idx === 0 ? presetV2?.savedParameters : undefined) || [],
              };
            });
            await handleBatchLoadHeroes(queuedSlots, false);
            return;
          }

          let detectedHeroId: string | null = null;
          if (presetV2 && presetV2.slots && presetV2.slots.length > 0) {
            detectedHeroId = presetV2.slots[0].heroId;
          } else {
            for (const entry of sessionData) {
              const m =
                entry.relativePath.match(/(?:Characters|Custom)[\\/](\d{4})/i) ||
                entry.relativePath.match(/^(\d{4})[\\/]/);
              if (m) {
                detectedHeroId = m[1];
                break;
              }
            }
          }

          let detectedHeroName: string | null = null;
          if (detectedHeroId) {
            try {
              const roster = await tauri.getHeroRoster(false);
              const hero = roster.heroes.find((h) => h.hero_id === detectedHeroId);
              if (hero) detectedHeroName = hero.display_name;
            } catch {}
          }

          setPendingRvfxp({
            filePath,
            presetV2,
            sessionData,
            detectedHeroId,
            detectedHeroName,
          });
          setShowRvfxpImport(true);
          debug.addLog(`Loaded preset for import: ${filePath}`);
        } catch (e: any) {
          alert(`Error reading preset file: ${e.message || e}`);
        }
        return;
      }

      if (rvfxpFiles.length > 1) {
        debug.addLog(`Queueing ${rvfxpFiles.length} presets into batch slots...`);
        const queuedSlots: QueuedPresetSlot[] = [];
        const roster = await tauri.getHeroRoster(false).catch(() => ({ heroes: [] }));
        for (let i = 0; i < rvfxpFiles.length; i++) {
          try {
            const fp = rvfxpFiles[i];
            const content = await tauri.readTextFile(fp);
            const parsed = JSON.parse(content);
            let hId = "1011";
            let customLabel =
              fp
                .split(/[\\/]/)
                .pop()
                ?.replace(/\.rvfxp$/i, "") || `Mod_${i + 1}`;
            let parsedRecipe: RvfxpRecipe | undefined;
            let parsedSessionData: SessionEntry[] = [];

            if (parsed && parsed.version === 2) {
              const p2 = parsed as RvfxpPresetV2;
              parsedRecipe = p2.recipe;
              parsedSessionData = p2.savedParameters || [];
              if (p2.slots?.[0]) {
                hId = p2.slots[0].heroId;
                customLabel = p2.slots[0].customLabel || customLabel;
              }
            } else if (Array.isArray(parsed)) {
              parsedSessionData = parsed as SessionEntry[];
              for (const entry of parsedSessionData) {
                const m =
                  entry.relativePath.match(/(?:Characters|Custom)[\\/](\d{4})/i) ||
                  entry.relativePath.match(/^(\d{4})[\\/]/);
                if (m) {
                  hId = m[1];
                  break;
                }
              }
              parsedRecipe = inferRecipeFromLegacySession(parsedSessionData);
            }

            const hName =
              roster.heroes.find((h) => h.hero_id === hId)?.display_name || `Hero ${hId}`;
            queuedSlots.push({
              slotId: `slot_${Date.now()}_${i}`,
              heroId: hId,
              heroName: hName,
              customLabel,
              recipe: parsedRecipe,
              sessionData: parsedSessionData,
            });
          } catch (e: any) {
            debug.addLog(`Error parsing preset ${rvfxpFiles[i]}: ${e.message || e}`);
          }
        }
        if (queuedSlots.length > 0) {
          await handleBatchLoadHeroes(queuedSlots, false);
        }
        return;
      }

      if (uassetFiles.length > 0) {
        setIsConverting(true);
        try {
          const basePath = uassetFiles[0].substring(
            0,
            Math.max(uassetFiles[0].lastIndexOf("/"), uassetFiles[0].lastIndexOf("\\")),
          );
          const result = await tauri.batchConvertFiles(uassetFiles, basePath);
          const fileObjs: FileObject[] = [];
          const srcMap: Record<string, { uassetPath: string; jsonPath: string }> = {};
          for (let i = 0; i < result.json_paths.length; i++) {
            const content = await tauri.readTextFile(result.json_paths[i]);
            const name = result.json_paths[i].split(/[\\/]/).pop() || "";
            const rel = result.json_paths[i].replace(/\\/g, "/").split("/Content/").pop() || name;
            fileObjs.push({ name, content, relativePath: rel });
            srcMap[rel] = { uassetPath: result.uasset_paths[i], jsonPath: result.json_paths[i] };
          }
          setUassetSourceMap(srcMap);
          const freshParams: ColorParam[] = [];
          const freshFiles: Record<string, any> = {};
          fileObjs.forEach((f) => {
            try {
              const json = JSON.parse(f.content);
              freshFiles[f.relativePath] = json;
              parseJsonAndExtractColors(
                json,
                f.name,
                f.relativePath,
                freshParams,
                filterDictionary,
                debug.addLog,
              );
            } catch {}
          });
          setOriginalFiles(freshFiles);
          setInitialHistory(freshParams);
          setSelectedParams(new Set(freshParams.map((p) => p.id)));
          debug.addLog(
            `Loaded ${freshParams.length} parameters from ${uassetFiles.length} dropped uassets.`,
          );
        } catch (err: any) {
          alert(`Failed to load dropped files: ${err.message || err}`);
        } finally {
          setIsConverting(false);
        }
      }
    },
    [debug, filterDictionary, handleBatchLoadHeroes, setInitialHistory],
  );

  // Global drag-drop event listeners (Tauri native + window fallback)
  useEffect(() => {
    const unlistenDropPromise = tauri.listen("tauri://drag-drop", (event: any) => {
      setIsDragging(false);
      const paths = event.payload?.paths;
      if (Array.isArray(paths) && paths.length > 0) {
        handleFilesDropped(paths);
      }
    });
    const unlistenEnterPromise = tauri.listen("tauri://drag-enter", () => {
      setIsDragging(true);
    });
    const unlistenLeavePromise = tauri.listen("tauri://drag-leave", () => {
      setIsDragging(false);
    });

    const handleWindowDragOver = (e: DragEvent) => {
      e.preventDefault();
      setIsDragging(true);
    };
    const handleWindowDragLeave = (e: DragEvent) => {
      if (
        e.clientX <= 0 ||
        e.clientY <= 0 ||
        e.clientX >= window.innerWidth ||
        e.clientY >= window.innerHeight
      ) {
        setIsDragging(false);
      }
    };
    const handleWindowDrop = (e: DragEvent) => {
      e.preventDefault();
      setIsDragging(false);
    };

    window.addEventListener("dragover", handleWindowDragOver);
    window.addEventListener("dragleave", handleWindowDragLeave);
    window.addEventListener("drop", handleWindowDrop);

    return () => {
      unlistenDropPromise.then((unlisten: () => void) => unlisten());
      unlistenEnterPromise.then((unlisten: () => void) => unlisten());
      unlistenLeavePromise.then((unlisten: () => void) => unlisten());
      window.removeEventListener("dragover", handleWindowDragOver);
      window.removeEventListener("dragleave", handleWindowDragLeave);
      window.removeEventListener("drop", handleWindowDrop);
    };
  }, [handleFilesDropped]);

  return (
    <div
      style={{ backgroundColor: "var(--bg-4)", color: "var(--text-3)" }}
      className="h-screen p-6 flex flex-col overflow-hidden"
    >
      <DebugConsole
        logs={debug.logs}
        showDebug={debug.showDebug}
        setShowDebug={debug.setShowDebug}
        clearLogs={debug.clearLogs}
      />
      <div className="w-full flex-1 flex flex-col min-h-0">
        <Header
          settings={settings}
          isProjectActive={colorParams.length > 0 || batchSlots.length > 0}
          projectTitle={
            isBatchMode ? `Batch (${batchSlots.length} Slots)` : currentHeroName || sessionName
          }
          onOpenSettings={() => setShowSettings(true)}
          onOpenFilterSettings={() => setShowFilterSettings(true)}
          onOpenVfxUpdater={() => setShowVfxUpdater(true)}
          onOpenConsole={() => setShowDiagnosticConsole(true)}
          onCloseProject={handleBackToMenu}
          onReset={handleReset}
          addDebugLog={debug.addLog}
        />

        {usmapLoading && (
          <div
            className="mt-2 px-4 py-2 text-sm flex items-center gap-2"
            style={{ backgroundColor: "var(--bg-2)", color: "var(--text-3)" }}
          >
            <svg
              className="animate-spin h-4 w-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <circle cx="12" cy="12" r="10" strokeDasharray="31.4 31.4" strokeDashoffset="10" />
            </svg>
            Updating mapping files...
          </div>
        )}

        <div className="mt-4 mb-0 flex-1 flex flex-col min-h-0">
          {showManualExtraction ? (
            <ManualExtractionPage
              onClose={() => setShowManualExtraction(false)}
              onExtract={async (paths) => {
                setShowManualExtraction(false);
                setIsConverting(true);
                try {
                  const res = await tauri.extractManualVfxFast(paths, (ev) => {
                    setConversionProgress({
                      current: ev.current,
                      total: ev.total,
                      fileName: ev.message,
                    });
                  });

                  const srcMap: UassetSourceMap = {};
                  for (const [rel, dbKey] of Object.entries(res.assetKeyMap)) {
                    srcMap[rel] = { uassetPath: dbKey, jsonPath: "", cacheKey: dbKey };
                  }

                  setActiveCacheScope(res.cacheScope);
                  setUassetSourceMap(srcMap);
                  setOriginalFiles({});
                  setInitialHistory(res.params);
                  setSelectedParams(new Set(res.params.map((p) => p.id)));

                  const uniqueFolders = [
                    ...new Set(
                      res.params.map((p) => {
                        const lastSlash = p.relativePath.lastIndexOf("/");
                        return lastSlash > 0 ? p.relativePath.substring(0, lastSlash) : "/";
                      }),
                    ),
                  ];
                  setFolders(uniqueFolders.sort());
                  setSelectedFolders(new Set(uniqueFolders));
                  debug.addLog(
                    `✓ Manual extraction loaded ${res.params.length} color params in ${res.elapsedMs}ms (${res.prunedCount} empty pruned, 0 loose JSONs)`,
                  );
                } catch (err: any) {
                  alert(`Manual extraction failed: ${err.message || err}`);
                } finally {
                  setIsConverting(false);
                  setConversionProgress({ current: 0, total: 0, fileName: "" });
                }
              }}
              addDebugLog={debug.addLog}
            />
          ) : colorParams.length > 0 ? (
            <div className="flex flex-col lg:flex-row gap-8 flex-1 min-h-0">
              {/* Left Global Controls */}
              <div className="lg:flex-shrink-0 global-controls-wrapper w-full flex flex-col min-h-0">
                <StyledPanel
                  title="Global Controls"
                  className="flex flex-col flex-1 min-h-0"
                  bodyClassName="flex flex-col flex-1 min-h-0 overflow-y-auto p-6 pt-8"
                >
                  <GlobalControls
                    masterColor={masterColor}
                    setMasterColor={setMasterColor}
                    hueShiftValue={hueShiftValue}
                    setHueShiftValue={setHueShiftValue}
                    useFiveColors={false}
                    shuffleColors={shuffleColors}
                    onShuffleColorChange={(i, c) => {
                      const nc = [...shuffleColors];
                      nc[i] = c;
                      setShuffleColors(nc);
                    }}
                    onAddShuffleColor={handleAddShuffleColor}
                    onRemoveShuffleColor={handleRemoveShuffleColor}
                    onSetShufflePaletteCount={handleSetShufflePaletteCount}
                    isProceduralShuffle={isProceduralShuffle}
                    setIsProceduralShuffle={setIsProceduralShuffle}
                    proceduralJitter={proceduralJitter}
                    setProceduralJitter={setProceduralJitter}
                    preserveIntensity={preserveIntensity}
                    setPreserveIntensity={setPreserveIntensity}
                    ignoreGrayscale={ignoreGrayscale}
                    setIgnoreGrayscale={setIgnoreGrayscale}
                    brightnessMultiplier={brightnessMultiplier}
                    setBrightnessMultiplier={setBrightnessMultiplier}
                    opacityValue={opacityValue}
                    setOpacityValue={setOpacityValue}
                    selectedCount={selectedParams.size}
                    onApplyMasterColor={applyMasterColor}
                    onApplyHueShift={applyHueShift}
                    onApplyShuffle={applyShuffle}
                    onApplyBrightnessMultiplier={applyBrightnessMultiplier}
                    onApplyOpacity={applyOpacity}
                    isBatchMode={isBatchMode}
                    batchCount={batchSlots.length}
                    applyToAllBatch={applyToAllBatch}
                    setApplyToAllBatch={setApplyToAllBatch}
                    onOpenTwelveColorModal={() => setShowTwelveColorModal(true)}
                  />
                </StyledPanel>
              </div>

              {/* Right Parameters Workspace */}
              <div className="flex-grow lg:flex-1 min-w-0 flex flex-col min-h-0">
                <StyledPanel
                  title="Parameters"
                  className="flex flex-col flex-1 min-h-0"
                  bodyClassName="flex flex-col flex-1 min-h-0 p-6 pt-8 pb-4"
                >
                  {/* ISOLATED SLOTS TAB BAR */}
                  {isBatchMode && batchSlots.length > 0 && (
                    <div
                      className="px-4 py-2 border-b flex items-center justify-between gap-3 overflow-x-auto"
                      style={{ borderColor: "var(--bg-2)", backgroundColor: "var(--bg-2)" }}
                    >
                      <div className="flex items-center gap-2 overflow-x-auto">
                        <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--accent-main)] flex-shrink-0">
                          SLOTS:
                        </span>
                        {batchSlots.map((slot, idx) => {
                          const isActive = activeSlotId === slot.slotId;
                          return (
                            <button
                              key={slot.slotId}
                              onClick={() => handleSwitchSlot(slot.slotId)}
                              className="px-3 py-1 text-xs border font-mono truncate transition-all duration-150"
                              style={{
                                backgroundColor: isActive ? "var(--accent-main)" : "var(--bg-3)",
                                color: isActive ? "var(--bg-4)" : "var(--text-2)",
                                borderColor: isActive ? "var(--accent-main)" : "var(--bg-1)",
                                fontWeight: isActive ? "bold" : "normal",
                              }}
                            >
                              #{idx + 1} {slot.customLabel}
                            </button>
                          );
                        })}
                      </div>

                      {/* BATCH SAVE ALL SLOTS BUTTON */}
                      <button
                        onClick={handleTriggerBatchSave}
                        disabled={isConverting}
                        className="px-3 py-1 text-xs font-bold uppercase tracking-wider flex-shrink-0 transition-all border"
                        style={{
                          backgroundColor: "#0284c7",
                          color: "white",
                          borderColor: "#38bdf8",
                        }}
                        title="Save each slot into its own separate mod folder automatically"
                      >
                        ⚡ Save All ({batchSlots.length}) Slots
                      </button>
                    </div>
                  )}

                  <div
                    className="px-4 pb-4 pt-0 flex flex-col gap-4 border-b flex-shrink-0"
                    style={{ borderColor: "var(--bg-2)" }}
                  >
                    <div className="flex flex-col gap-4 w-full">
                      {/* Project Filename & Save Controls */}
                      <div className="flex flex-col sm:flex-row items-center justify-between gap-4 w-full">
                        <div className="flex items-center gap-2 w-full sm:w-auto">
                          <label
                            htmlFor="sessionNameInput"
                            className="text-sm"
                            style={{ color: "var(--text-3)" }}
                          >
                            Project Filename:
                          </label>
                          <input
                            id="sessionNameInput"
                            type="text"
                            value={sessionName}
                            onChange={(e) => setSessionName(e.target.value)}
                            className="w-48 px-3 py-1 rounded-none focus:outline-none focus:ring-2"
                            style={{
                              backgroundColor: "var(--bg-2)",
                              borderColor: "var(--bg-1)",
                              color: "var(--text-2)",
                            }}
                          />
                          <span className="text-sm" style={{ color: "var(--text-4)" }}>
                            .rvfxp
                          </span>
                          <button
                            onClick={handleImportSession}
                            title="Import Project (.rvfxp)"
                            className="flex items-center justify-center w-8 h-8 rounded-none transition-colors shadow-md ml-2"
                            style={{ backgroundColor: "var(--bg-1)", color: "var(--text-1)" }}
                          >
                            <svg
                              xmlns="http://www.w3.org/2000/svg"
                              width="16"
                              height="16"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2"
                            >
                              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                              <polyline points="7 10 12 15 17 10" />
                              <line x1="12" y1="15" x2="12" y2="3" />
                            </svg>
                          </button>
                          <button
                            onClick={() => handleExportSession(false)}
                            title="Export Selected Slot to Project (.rvfxp)"
                            className="flex items-center justify-center w-8 h-8 rounded-none transition-colors shadow-md"
                            style={{ backgroundColor: "var(--bg-1)", color: "var(--text-1)" }}
                          >
                            <svg
                              xmlns="http://www.w3.org/2000/svg"
                              width="16"
                              height="16"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2"
                            >
                              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                              <polyline points="17 8 12 3 7 8" />
                              <line x1="12" y1="3" x2="12" y2="15" />
                            </svg>
                          </button>
                          {isBatchMode && batchSlots.length > 1 && (
                            <button
                              onClick={() => handleExportSession(true)}
                              title={`Export All ${batchSlots.length} Slots to Master Workspace Profile (.rvfxp)`}
                              className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold rounded-none transition-colors shadow-md ml-1"
                              style={{
                                backgroundColor: "rgba(6, 182, 212, 0.15)",
                                borderColor: "rgba(6, 182, 212, 0.4)",
                                color: "#22d3ee",
                              }}
                            >
                              <svg
                                xmlns="http://www.w3.org/2000/svg"
                                width="13"
                                height="13"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                              >
                                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                                <polyline points="17 8 12 3 7 8" />
                                <line x1="12" y1="3" x2="12" y2="15" />
                              </svg>
                              <span>Export All ({batchSlots.length})</span>
                            </button>
                          )}
                        </div>

                        <div className="flex items-center gap-2 w-full sm:w-auto justify-end">
                          {saveStatus && (
                            <span
                              className="text-xs whitespace-nowrap mr-2"
                              style={{ color: "var(--text-4)" }}
                            >
                              {saveStatus}
                            </span>
                          )}
                          <button
                            onClick={handleResetSelected}
                            title="Reset Selected to Original"
                            className="px-3 py-2 font-medium rounded-none transition-colors shadow-md disabled:opacity-50"
                            style={{ backgroundColor: "var(--bg-1)", color: "var(--text-1)" }}
                            disabled={selectedParams.size === 0}
                          >
                            <span className="text-sm">Reset</span>
                          </button>
                          <button
                            onClick={handleUndo}
                            title="Undo (Ctrl+Z)"
                            className="p-2 font-medium rounded-none transition-colors shadow-md disabled:opacity-50"
                            style={{ backgroundColor: "var(--bg-1)", color: "var(--text-1)" }}
                            disabled={historyIndex === 0}
                          >
                            <svg
                              xmlns="http://www.w3.org/2000/svg"
                              width="20"
                              height="20"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2"
                            >
                              <polyline points="1 4 1 10 7 10" />
                              <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
                            </svg>
                          </button>
                          <button
                            onClick={handleRedo}
                            title="Redo (Ctrl+Y)"
                            className="p-2 font-medium rounded-none transition-colors shadow-md disabled:opacity-50"
                            style={{ backgroundColor: "var(--bg-1)", color: "var(--text-1)" }}
                            disabled={historyIndex >= historyLength - 1}
                          >
                            <svg
                              xmlns="http://www.w3.org/2000/svg"
                              width="20"
                              height="20"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2"
                            >
                              <polyline points="23 4 23 10 17 10" />
                              <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
                            </svg>
                          </button>

                          <button
                            onClick={handleTriggerSave}
                            disabled={isConverting}
                            title="Save current hero mod (1-Click IoStore or Loose UAssets)"
                            className="flex items-center gap-2 px-6 py-2 font-medium rounded-none transition-colors shadow-md disabled:opacity-50 whitespace-nowrap"
                            style={{
                              backgroundColor: "var(--accent-green)",
                              color: "var(--text-1)",
                            }}
                          >
                            <svg
                              className="w-5 h-5 flex-shrink-0"
                              fill="none"
                              stroke="currentColor"
                              viewBox="0 0 24 24"
                            >
                              <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                strokeWidth="2"
                                d="M17 21v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4M7 21h10M5 21H3V5a2 2 0 012-2h14a2 2 0 012 2v14a2 2 0 01-2 2h-2M12 11v-4M9 11h6"
                              />
                            </svg>
                            Save Mod
                          </button>
                        </div>
                      </div>

                      {/* Parameter Filters */}
                      <div className="flex items-center gap-4">
                        <input
                          type="text"
                          placeholder="Filter by name..."
                          value={searchTerm}
                          onChange={(e) => setSearchTerm(e.target.value)}
                          className="flex-1 px-3 py-2 rounded-none focus:outline-none focus:ring-2"
                          style={{
                            backgroundColor: "var(--bg-2)",
                            borderColor: "var(--bg-1)",
                            color: "var(--text-2)",
                          }}
                        />
                        <label
                          className="flex items-center text-sm cursor-pointer whitespace-nowrap"
                          style={{ color: "var(--text-3)" }}
                        >
                          <input
                            type="checkbox"
                            checked={showColor}
                            onChange={() => setShowColor(!showColor)}
                            className="w-4 h-4 mr-2"
                          />
                          Show Color
                        </label>
                        <label
                          className="flex items-center text-sm cursor-pointer whitespace-nowrap"
                          style={{ color: "var(--text-3)" }}
                        >
                          <input
                            type="checkbox"
                            checked={showGrayscale}
                            onChange={() => setShowGrayscale(!showGrayscale)}
                            className="w-4 h-4 mr-2"
                          />
                          Show Grayscale
                        </label>
                        <label
                          className="flex items-center text-sm cursor-pointer whitespace-nowrap"
                          style={{ color: "var(--text-3)" }}
                        >
                          <input
                            type="checkbox"
                            checked={showEnemy}
                            onChange={() => setShowEnemy(!showEnemy)}
                            className="w-4 h-4 mr-2"
                          />
                          Show Enemy
                        </label>
                      </div>

                      {/* Dual Range Sliders */}
                      {baseFilteredParams.length > 0 && (
                        <div className="flex flex-row gap-6 w-full">
                          <div className="flex-1 min-w-0">
                            <ColorRangeFilter
                              colorParams={baseFilteredParams}
                              hueRange={hueRange}
                              onHueRangeChange={setHueRange}
                            />
                          </div>
                          <div className="flex-1 min-w-0">
                            <LumaRangeFilter
                              colorParams={baseFilteredParams}
                              lumaRange={lumaRange}
                              onLumaRangeChange={setLumaRange}
                            />
                          </div>
                        </div>
                      )}

                      {/* Folders List (Isolated for current active hero only) */}
                      {folders.length > 1 && (
                        <div>
                          <h4
                            className="text-xs font-medium mb-1"
                            style={{ color: "var(--text-3)" }}
                          >
                            Filter by Folder:
                          </h4>
                          <div className="flex flex-wrap gap-x-4 gap-y-2">
                            {folders.map((folder) => (
                              <label
                                key={folder}
                                className="flex items-center text-xs cursor-pointer"
                                style={{ color: "var(--text-3)" }}
                              >
                                <input
                                  type="checkbox"
                                  checked={selectedFolders.has(folder)}
                                  onClick={(e) => {
                                    if (e.altKey) {
                                      e.preventDefault();
                                      handleFolderToggle(folder, true);
                                    }
                                  }}
                                  onChange={(e) => {
                                    if (!(e.nativeEvent as MouseEvent).altKey)
                                      handleFolderToggle(folder);
                                  }}
                                  className="w-3 h-3 mr-1"
                                />
                                {folder === "/" ? "Root" : folder}
                              </label>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>

                    <p className="text-sm" style={{ color: "var(--text-4)" }}>
                      {filteredParams.length} color parameters found across {filteredAssetCount}{" "}
                      assets for{" "}
                      <strong className="text-white">{currentHeroName || sessionName}</strong>.{" "}
                      <span style={{ color: "var(--accent-main)" }}>
                        {selectedParams.size} selected.
                      </span>
                    </p>
                  </div>

                  <ParameterTable
                    filteredParams={filteredParams}
                    selectedParams={selectedParams}
                    hueShiftValue={hueShiftValue}
                    ignoreGrayscale={ignoreGrayscale}
                    preserveIntensity={preserveIntensity}
                    sortConfig={sortConfig}
                    onSelectionChange={handleSelectionChange}
                    onSelectAll={handleSelectAll}
                    onParamChange={handleParamChange}
                    onRequestSort={requestSort}
                  />
                </StyledPanel>
              </div>
            </div>
          ) : (
            <LoadFilesPanel
              settings={settings}
              isDragging={isDragging}
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                setIsDragging(false);
              }}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
              }}
              onSelectFolder={async () => {
                const selectedPath = (await tauri.openDialog({
                  directory: true,
                  multiple: false,
                })) as string;
                if (!selectedPath) return;
                setIsConverting(true);
                const result = await tauri.batchConvertDirectory(selectedPath);
                const fileObjs: FileObject[] = [];
                const srcMap: Record<string, { uassetPath: string; jsonPath: string }> = {};
                const normSelectedPath = selectedPath.replace(/\\/g, "/").replace(/\/+$/, "");
                for (let i = 0; i < result.json_paths.length; i++) {
                  const jsonPath = result.json_paths[i];
                  const uassetPath = result.uasset_paths[i] || "";
                  const content = await tauri.readTextFile(jsonPath);
                  const normJsonPath = jsonPath.replace(/\\/g, "/");
                  const normUassetPath = uassetPath.replace(/\\/g, "/");
                  const name = normJsonPath.split("/").pop() || "";
                  let relPath = "";
                  if (normUassetPath && normUassetPath.startsWith(normSelectedPath)) {
                    relPath = normUassetPath.substring(normSelectedPath.length).replace(/^\/+/, "");
                  } else if (normUassetPath.includes("/Content/")) {
                    relPath = normUassetPath.split("/Content/").pop() || name;
                  } else {
                    relPath = name;
                  }
                  fileObjs.push({ name, content, relativePath: relPath });
                  srcMap[relPath] = { uassetPath, jsonPath };
                }
                setUassetSourceMap(srcMap);
                const freshParams: ColorParam[] = [];
                const freshFiles: Record<string, any> = {};
                fileObjs.forEach((f) => {
                  try {
                    const json = JSON.parse(f.content);
                    freshFiles[f.relativePath] = json;
                    parseJsonAndExtractColors(
                      json,
                      f.name,
                      f.relativePath,
                      freshParams,
                      filterDictionary,
                      debug.addLog,
                    );
                  } catch {}
                });
                setOriginalFiles(freshFiles);
                setInitialHistory(freshParams);
                setSelectedParams(new Set(freshParams.map((p) => p.id)));
                const uniqueFolders = [
                  ...new Set(
                    freshParams.map((p) => {
                      const lastSlash = p.relativePath.lastIndexOf("/");
                      return lastSlash > 0 ? p.relativePath.substring(0, lastSlash) : "/";
                    }),
                  ),
                ];
                setFolders(uniqueFolders.sort());
                setSelectedFolders(new Set(uniqueFolders));
                setIsConverting(false);
              }}
              onBrowseHeroes={() => setShowHeroBrowser(true)}
              onManualExtraction={() => setShowManualExtraction(true)}
            />
          )}
        </div>
      </div>

      {/* MODALS */}
      {showSettings && (
        <SettingsModal
          settings={settings}
          setSettings={setSettings}
          heroBrowserCacheInfo={heroBrowserCacheInfo}
          vfxCacheInfo={vfxCacheInfo}
          manualCacheInfo={manualCacheInfo}
          onClose={() => setShowSettings(false)}
          onClearHeroBrowserCache={async () => {
            await tauri.clearHeroBrowserCache();
            setHeroBrowserCacheInfo({ fileCount: 0, totalSizeBytes: 0 });
          }}
          onClearVfxCache={async () => {
            await tauri.clearVfxCache();
            setVfxCacheInfo({ fileCount: 0, totalSizeBytes: 0 });
          }}
          onClearManualCache={async () => {
            await tauri.clearManualCache();
            setManualCacheInfo({ fileCount: 0, totalSizeBytes: 0 });
          }}
        />
      )}

      {showFilterSettings && (
        <FilterSettingsModal
          filterDictionary={filterDictionary}
          onChangeDictionary={async (dict) => {
            setFilterDictionary(dict);
            await tauri.setFilterDictionary(dict);
          }}
          onClose={() => setShowFilterSettings(false)}
          onReset={() => setFilterDictionary(DEFAULT_FILTER_DICTIONARY)}
        />
      )}

      {showHeroBrowser && (
        <HeroBrowserModal
          onClose={() => setShowHeroBrowser(false)}
          onSelectHero={handleHeroSelect}
          onBatchLoadHeroes={handleBatchLoadHeroes}
          addDebugLog={debug.addLog}
        />
      )}

      {showTwelveColorModal && currentHeroId && (
        <AutoTwelveColorModal
          heroId={currentHeroId}
          heroName={currentHeroName || currentHeroId}
          colorParams={colorParams}
          originalFiles={originalFiles}
          uassetSourceMap={uassetSourceMap}
          preserveIntensity={preserveIntensity}
          ignoreGrayscale={ignoreGrayscale}
          onClose={() => setShowTwelveColorModal(false)}
          addDebugLog={debug.addLog}
        />
      )}

      {showRvfxpImport && pendingRvfxp && (
        <RvfxpImportModal
          filePath={pendingRvfxp.filePath}
          presetV2={pendingRvfxp.presetV2}
          sessionData={pendingRvfxp.sessionData}
          detectedHeroId={pendingRvfxp.detectedHeroId}
          detectedHeroName={pendingRvfxp.detectedHeroName}
          currentLoadedHeroId={currentHeroId}
          onApplyExactMatch={handleApplyRvfxpCurrent}
          onApplyRecipeFresh={handleApplyRecipeFresh}
          onClose={() => {
            setShowRvfxpImport(false);
            setPendingRvfxp(null);
          }}
        />
      )}

      {showVfxUpdater && (
        <VfxUpdaterModal
          initialUsmapPath={settings.usmapPath}
          initialModPath={updaterInitialModPath}
          onClose={() => {
            setShowVfxUpdater(false);
            setUpdaterInitialModPath(null);
          }}
          addDebugLog={debug.addLog}
        />
      )}

      {showDiagnosticConsole && (
        <DiagnosticConsoleModal onClose={() => setShowDiagnosticConsole(false)} />
      )}

      <SaveModModal
        isOpen={showSaveModModal}
        onClose={() => setShowSaveModModal(false)}
        onConfirm={handleConfirmSaveMod}
        isBatch={saveModalIsBatch}
        slots={batchSlots}
        initialModName={
          saveModalIsBatch
            ? "Batch_VFX_Mods"
            : sessionName.replace(/\.rvfxp$/i, "").replace(/\s+/g, "_")
        }
      />

      {isConverting && <ConversionProgressOverlay conversionProgress={conversionProgress} />}

      {/* Global Drag-and-Drop Visual Overlay */}
      {isDragging && (
        <div
          className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/85 backdrop-blur-sm pointer-events-none border-4 border-dashed"
          style={{ borderColor: "var(--accent-main)" }}
        >
          <div className="p-8 text-center space-y-3">
            <div
              className="w-16 h-16 mx-auto rounded-full flex items-center justify-center border-2"
              style={{
                backgroundColor: "var(--bg-2)",
                borderColor: "var(--accent-main)",
                color: "var(--accent-main)",
              }}
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="32"
                height="32"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
              >
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" y1="15" x2="12" y2="3" />
              </svg>
            </div>
            <h2 className="text-2xl font-bold text-white tracking-wide">
              Drop Files into Marvel Rivals VFX Editor
            </h2>
            <p className="text-sm font-mono text-gray-300">
              • Drop <span className="text-[var(--accent-main)] font-bold">.rvfxp</span> to load
              presets (multi-file drops batch queue)
              <br />• Drop <span className="text-[var(--accent-main)] font-bold">.uasset</span> to
              extract and edit parameters
              <br />• Drop <span className="text-[var(--accent-main)] font-bold">
                .pak / .utoc
              </span>{" "}
              to update out-of-date mods
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
