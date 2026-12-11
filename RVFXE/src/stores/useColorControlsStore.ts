import { create } from "zustand";

interface ColorControlsState {
  masterColor: string;
  hueShiftValue: number;
  shuffleColors: string[];
  isProceduralShuffle: boolean;
  proceduralJitter: number;
  brightnessMultiplier: number;
  opacityValue: number;
  preserveIntensity: boolean;
  ignoreGrayscale: boolean;
  applyToAllBatch: boolean;

  setMasterColor: (v: string) => void;
  setHueShiftValue: (v: number) => void;
  setShuffleColors: (v: string[] | ((prev: string[]) => string[])) => void;
  setIsProceduralShuffle: (v: boolean) => void;
  setProceduralJitter: (v: number) => void;
  setBrightnessMultiplier: (v: number) => void;
  setOpacityValue: (v: number) => void;
  setPreserveIntensity: (v: boolean) => void;
  setIgnoreGrayscale: (v: boolean) => void;
  setApplyToAllBatch: (v: boolean) => void;
  addShuffleColor: () => void;
  removeShuffleColor: (index: number) => void;
  setShufflePaletteCount: (count: number) => void;
}

export const useColorControlsStore = create<ColorControlsState>((set) => ({
  masterColor: "#00aaff",
  hueShiftValue: 0,
  shuffleColors: ["#ff0000", "#00ff00", "#0000ff"],
  isProceduralShuffle: false,
  proceduralJitter: 0.35,
  brightnessMultiplier: 1.0,
  opacityValue: 1.0,
  preserveIntensity: true,
  ignoreGrayscale: true,
  applyToAllBatch: false,

  setMasterColor: (masterColor) => set({ masterColor }),
  setHueShiftValue: (hueShiftValue) => set({ hueShiftValue }),
  setShuffleColors: (v) =>
    set((s) => ({
      shuffleColors: typeof v === "function" ? v(s.shuffleColors) : v,
    })),
  setIsProceduralShuffle: (isProceduralShuffle) => set({ isProceduralShuffle }),
  setProceduralJitter: (proceduralJitter) => set({ proceduralJitter }),
  setBrightnessMultiplier: (brightnessMultiplier) => set({ brightnessMultiplier }),
  setOpacityValue: (opacityValue) => set({ opacityValue }),
  setPreserveIntensity: (preserveIntensity) => set({ preserveIntensity }),
  setIgnoreGrayscale: (ignoreGrayscale) => set({ ignoreGrayscale }),
  setApplyToAllBatch: (applyToAllBatch) => set({ applyToAllBatch }),
  addShuffleColor: () =>
    set((s) => ({
      shuffleColors: [
        ...s.shuffleColors,
        `#${Math.floor(Math.random() * 16777215)
          .toString(16)
          .padStart(6, "0")}`,
      ],
    })),
  removeShuffleColor: (index) =>
    set((s) => ({
      shuffleColors: s.shuffleColors.filter((_, i) => i !== index),
    })),
  setShufflePaletteCount: (count) =>
    set((s) => {
      if (s.shuffleColors.length === count) return s;
      if (s.shuffleColors.length < count) {
        const added: string[] = [];
        for (let i = s.shuffleColors.length; i < count; i++) {
          added.push(
            `#${Math.floor(Math.random() * 16777215)
              .toString(16)
              .padStart(6, "0")}`,
          );
        }
        return { shuffleColors: [...s.shuffleColors, ...added] };
      }
      return { shuffleColors: s.shuffleColors.slice(0, count) };
    }),
}));
