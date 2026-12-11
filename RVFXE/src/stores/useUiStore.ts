import { create } from "zustand";
import type { ConversionProgress } from "@/types";

interface UiStoreState {
  showSettings: boolean;
  showFilterSettings: boolean;
  showHeroBrowser: boolean;
  showManualExtraction: boolean;
  showVfxUpdater: boolean;
  showConsole: boolean;
  showSaveModal: boolean;
  saveModalIsBatch: boolean;
  showClearCache: boolean;
  showAutoTwelveColor: boolean;
  showRvfxpImport: boolean;
  isConverting: boolean;
  conversionProgress: ConversionProgress;
  saveStatus: string;
  isDraggingOver: boolean;

  setShowSettings: (v: boolean) => void;
  setShowFilterSettings: (v: boolean) => void;
  setShowHeroBrowser: (v: boolean) => void;
  setShowManualExtraction: (v: boolean) => void;
  setShowVfxUpdater: (v: boolean) => void;
  setShowConsole: (v: boolean) => void;
  setShowSaveModal: (v: boolean) => void;
  setSaveModalIsBatch: (v: boolean) => void;
  setShowClearCache: (v: boolean) => void;
  setShowAutoTwelveColor: (v: boolean) => void;
  setShowRvfxpImport: (v: boolean) => void;
  setIsConverting: (v: boolean) => void;
  setConversionProgress: (p: ConversionProgress) => void;
  setSaveStatus: (s: string) => void;
  setIsDraggingOver: (v: boolean) => void;
}

export const useUiStore = create<UiStoreState>((set) => ({
  showSettings: false,
  showFilterSettings: false,
  showHeroBrowser: false,
  showManualExtraction: false,
  showVfxUpdater: false,
  showConsole: false,
  showSaveModal: false,
  saveModalIsBatch: false,
  showClearCache: false,
  showAutoTwelveColor: false,
  showRvfxpImport: false,
  isConverting: false,
  conversionProgress: { current: 0, total: 0, fileName: "" },
  saveStatus: "",
  isDraggingOver: false,

  setShowSettings: (showSettings) => set({ showSettings }),
  setShowFilterSettings: (showFilterSettings) => set({ showFilterSettings }),
  setShowHeroBrowser: (showHeroBrowser) => set({ showHeroBrowser }),
  setShowManualExtraction: (showManualExtraction) => set({ showManualExtraction }),
  setShowVfxUpdater: (showVfxUpdater) => set({ showVfxUpdater }),
  setShowConsole: (showConsole) => set({ showConsole }),
  setShowSaveModal: (showSaveModal) => set({ showSaveModal }),
  setSaveModalIsBatch: (saveModalIsBatch) => set({ saveModalIsBatch }),
  setShowClearCache: (showClearCache) => set({ showClearCache }),
  setShowAutoTwelveColor: (showAutoTwelveColor) => set({ showAutoTwelveColor }),
  setShowRvfxpImport: (showRvfxpImport) => set({ showRvfxpImport }),
  setIsConverting: (isConverting) => set({ isConverting }),
  setConversionProgress: (conversionProgress) => set({ conversionProgress }),
  setSaveStatus: (saveStatus) => set({ saveStatus }),
  setIsDraggingOver: (isDraggingOver) => set({ isDraggingOver }),
}));
