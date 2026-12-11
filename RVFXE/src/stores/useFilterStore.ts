import { create } from "zustand";
import type { SortConfig } from "@/types";

interface FilterStoreState {
  searchTerm: string;
  showGrayscale: boolean;
  showColor: boolean;
  showEnemy: boolean;
  folders: string[];
  selectedFolders: Set<string>;
  hueRange: [number, number];
  lumaRange: [number, number];
  sortConfig: SortConfig;

  setSearchTerm: (v: string) => void;
  setShowGrayscale: (v: boolean) => void;
  setShowColor: (v: boolean) => void;
  setShowEnemy: (v: boolean) => void;
  setFolders: (folders: string[]) => void;
  setSelectedFolders: (folders: Set<string>) => void;
  toggleFolder: (folder: string, isAlt?: boolean) => void;
  setHueRange: (range: [number, number]) => void;
  setLumaRange: (range: [number, number]) => void;
  requestSort: (key: string) => void;
  resetFilters: () => void;
}

export const useFilterStore = create<FilterStoreState>((set) => ({
  searchTerm: "",
  showGrayscale: true,
  showColor: true,
  showEnemy: true,
  folders: [],
  selectedFolders: new Set(),
  hueRange: [0, 360],
  lumaRange: [0, 100],
  sortConfig: { key: null, direction: "none" },

  setSearchTerm: (searchTerm) => set({ searchTerm }),
  setShowGrayscale: (showGrayscale) => set({ showGrayscale }),
  setShowColor: (showColor) => set({ showColor }),
  setShowEnemy: (showEnemy) => set({ showEnemy }),
  setFolders: (folders) => set({ folders }),
  setSelectedFolders: (selectedFolders) => set({ selectedFolders }),
  toggleFolder: (folder, isAlt = false) =>
    set((state) => {
      if (isAlt) return { selectedFolders: new Set([folder]) };
      const next = new Set(state.selectedFolders);
      if (next.has(folder)) next.delete(folder);
      else next.add(folder);
      return { selectedFolders: next };
    }),
  setHueRange: (hueRange) => set({ hueRange }),
  setLumaRange: (lumaRange) => set({ lumaRange }),
  requestSort: (key) =>
    set((state) => {
      let direction: SortConfig["direction"] = "ascending";
      let nextKey: string | null = key;
      if (state.sortConfig.key === key && state.sortConfig.direction === "ascending") {
        direction = "descending";
      } else if (state.sortConfig.key === key && state.sortConfig.direction === "descending") {
        direction = "none";
        nextKey = null;
      }
      return { sortConfig: { key: nextKey, direction } };
    }),
  resetFilters: () =>
    set({
      searchTerm: "",
      showGrayscale: true,
      showColor: true,
      showEnemy: true,
      folders: [],
      selectedFolders: new Set(),
      hueRange: [0, 360],
      lumaRange: [0, 100],
      sortConfig: { key: null, direction: "none" },
    }),
}));
