import { describe, expect, it } from "vitest";
import type { ColorParam, RvfxpRecipe } from "@/types";
import {
  applyColorToParam,
  applyHueShiftToRgba,
  applyRecipeToParams,
  generateProceduralColors,
  hexToRgba,
  inferRecipeFromLegacySession,
  isEnemyParameter,
} from "@/utils/color";
import { formatCustomLabel } from "@/utils/helpers";

describe("Color Engine Parity & Regression Guards", () => {
  it("recovers from #000000 black lock during repeated 2-color (#000000 + #ff0000) shuffles", () => {
    const original = { R: 2.5, G: 0.4, B: 0.2, A: 1.0 };
    const black = hexToRgba("#000000");
    const red = hexToRgba("#ff0000");

    // Step 1: Turn parameter black (#000000)
    const afterBlack = applyColorToParam(original, black, {
      preserveIntensity: true,
      ignoreGrayscale: true,
      originalRgba: original,
    });
    expect(afterBlack.R).toBe(0);
    expect(afterBlack.G).toBe(0);
    expect(afterBlack.B).toBe(0);

    // Step 2: Re-shuffle to red (#ff0000) MUST recover original HDR intensity (2.5)
    const afterRed = applyColorToParam(afterBlack, red, {
      preserveIntensity: true,
      ignoreGrayscale: true,
      originalRgba: original,
    });
    expect(afterRed.R).toBeCloseTo(2.5, 4);
    expect(afterRed.G).toBeCloseTo(0, 4);
    expect(afterRed.B).toBeCloseTo(0, 4);
  });

  it("skips true grayscale params when ignoreGrayscale is enabled", () => {
    const gray = { R: 0.5, G: 0.5, B: 0.5, A: 1.0 };
    const res = applyColorToParam(gray, hexToRgba("#ff00aa"), {
      preserveIntensity: true,
      ignoreGrayscale: true,
      originalRgba: gray,
    });
    expect(res).toEqual(gray);
  });

  it("preserves enemy vs friendly color separation during recipe application", () => {
    const params: ColorParam[] = [
      {
        id: "p1",
        fileName: "MI_Ally.json",
        paramName: "BaseColor",
        path: ["Exports", 0],
        rgba: { R: 1, G: 0.2, B: 0.1, A: 1 },
        originalRgba: { R: 1, G: 0.2, B: 0.1, A: 1 },
        relativePath: "1050/Materials/MI_Ally.json",
      },
      {
        id: "p2",
        fileName: "MI_Enemy_Ring.json",
        paramName: "EnemyColor",
        path: ["Exports", 0],
        rgba: { R: 0.1, G: 0.8, B: 1.0, A: 1 },
        originalRgba: { R: 0.1, G: 0.8, B: 1.0, A: 1 },
        relativePath: "1050/Materials/MI_Enemy_Ring.json",
      },
    ];

    expect(isEnemyParameter(params[0])).toBe(false);
    expect(isEnemyParameter(params[1])).toBe(true);

    const recipe: RvfxpRecipe = {
      mode: "single",
      masterColor: "#ff66cc",
      enemyColor: "#ff0000",
      preserveIntensity: true,
      ignoreGrayscale: true,
    };

    applyRecipeToParams(params, recipe);
    // Friendly param gets pink (#ff66cc) -> B > 0.5
    expect(params[0].rgba.B).toBeGreaterThan(0.5);
    // Enemy param gets pure red (#ff0000) -> G === 0, B === 0
    expect(params[1].rgba.R).toBeCloseTo(1.0, 4);
    expect(params[1].rgba.G).toBeCloseTo(0.0, 4);
    expect(params[1].rgba.B).toBeCloseTo(0.0, 4);
  });

  it("preserves uppercase acronym casing in custom mod labels", () => {
    expect(formatCustomLabel("IronFistRGB_VFX", "Iron Fist")).toBe("IronFistRGB_VFX");
    expect(formatCustomLabel("TheHoodBR_VFX", "The Hood")).toBe("TheHoodBR_VFX");
    expect(formatCustomLabel("SquirrelGirlPRP_VFX", "Squirrel Girl")).toBe("SquirrelGirlPRP_VFX");
  });

  it("generates deterministic procedural colors and valid hue shifts", () => {
    const a = generateProceduralColors(["#ff0000", "#0000ff"], 16, 0.35);
    const b = generateProceduralColors(["#ff0000", "#0000ff"], 16, 0.35);
    expect(a).toEqual(b);
    expect(a).toHaveLength(16);

    const shifted = applyHueShiftToRgba({ R: 2.0, G: 0.0, B: 0.0, A: 1.0 }, 120, true);
    expect(shifted.G).toBeGreaterThan(0.9);
  });

  it("infers recipe from legacy session entries without crashing", () => {
    const recipe = inferRecipeFromLegacySession([
      { relativePath: "1050/MI_A", paramName: "BaseColor", rgba: { R: 1, G: 0.44, B: 0.88, A: 1 } },
      {
        relativePath: "1050/MI_Enemy",
        paramName: "EnemyColor",
        rgba: { R: 1, G: 0, B: 0.29, A: 1 },
      },
    ]);
    expect(recipe.masterColor).toMatch(/^#[0-9a-f]{6}$/i);
    expect(recipe.enemyColor).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it("does not invent a fake enemyColor on all-black or multi-color shuffle presets", () => {
    const blackPreset = inferRecipeFromLegacySession([
      { relativePath: "1066/MI_A", paramName: "BaseColor", rgba: { R: 0, G: 0, B: 0, A: 1 } },
      {
        relativePath: "1066/MI_A",
        paramName: "Step1Color_Enemy",
        rgba: { R: 0, G: 0, B: 0, A: 1 },
      },
    ]);
    expect(blackPreset.enemyColor).toBeUndefined();

    const rgbShufflePreset = inferRecipeFromLegacySession([
      { relativePath: "1052/MI_1", paramName: "Step1Color", rgba: { R: 1, G: 0, B: 0, A: 1 } },
      { relativePath: "1052/MI_2", paramName: "Step2Color", rgba: { R: 0, G: 1, B: 0, A: 1 } },
      { relativePath: "1052/MI_3", paramName: "Step3Color", rgba: { R: 0, G: 0, B: 1, A: 1 } },
      {
        relativePath: "1052/MI_1",
        paramName: "Step1Color_Enemy",
        rgba: { R: 1, G: 0, B: 0, A: 1 },
      },
      {
        relativePath: "1052/MI_2",
        paramName: "Step2Color_Enemy",
        rgba: { R: 0, G: 1, B: 0, A: 1 },
      },
      {
        relativePath: "1052/MI_3",
        paramName: "Step3Color_Enemy",
        rgba: { R: 0, G: 0, B: 1, A: 1 },
      },
    ]);
    expect(rgbShufflePreset.enemyColor).toBeUndefined();
  });

  it("applies shuffle palette to enemy params instead of leaking stale masterColor when enemyColor is unset", () => {
    const params: ColorParam[] = [
      {
        id: "f1",
        fileName: "MI_F.json",
        paramName: "Step1Color",
        path: ["Exports", 0],
        rgba: { R: 0.2, G: 0.5, B: 1.0, A: 1 },
        originalRgba: { R: 0.2, G: 0.5, B: 1.0, A: 1 },
        relativePath: "1052/MI_F.json",
      },
      {
        id: "e1",
        fileName: "MI_F.json",
        paramName: "Step1Color_Enemy",
        path: ["Exports", 0],
        rgba: { R: 0.2, G: 0.5, B: 1.0, A: 1 },
        originalRgba: { R: 0.2, G: 0.5, B: 1.0, A: 1 },
        relativePath: "1052/MI_F.json",
      },
    ];

    const recipe: RvfxpRecipe = {
      mode: "shuffle",
      masterColor: "#ff1a6a", // stale single-color picker value that must NOT bleed onto enemy!
      shufflePalette: ["#00ff00", "#0000ff"],
      preserveIntensity: true,
      ignoreGrayscale: true,
    };

    applyRecipeToParams(params, recipe);
    // Neither friendly nor enemy should receive stale #ff1a6a (R > 0.5)
    expect(params[0].rgba.R).toBeCloseTo(0, 4);
    expect(params[1].rgba.R).toBeCloseTo(0, 4);
  });
});
