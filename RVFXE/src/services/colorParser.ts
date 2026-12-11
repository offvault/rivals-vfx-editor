/**
 * Color parameter extraction from JSON asset files.
 * Handles multiple UAsset JSON format types.
 */
import type { ColorParam, FilterDictionary } from "@/types";

/**
 * Build a param-name matcher with the keyword lists lowercased once, not per call.
 */
function makeParamFilter(
  filterDictionary: FilterDictionary,
): (paramName: string, isExplicitVectorParam?: boolean) => boolean {
  if (!filterDictionary) return () => true;

  const includeKeywords = (filterDictionary.include_keywords || [])
    .map((k) => String(k).toLowerCase())
    .filter(Boolean);
  const excludeKeywords = (filterDictionary.exclude_keywords || [])
    .map((k) => String(k).toLowerCase())
    .filter(Boolean);

  return (paramName: string, isExplicitVectorParam = false) => {
    const paramNameLower = (paramName || "").toLowerCase();
    if (excludeKeywords.some((keyword) => paramNameLower.includes(keyword))) {
      return false;
    }

    // VectorParameterValues are explicitly exposed by material shader designers for tinting/coloring
    if (isExplicitVectorParam) return true;

    if (includeKeywords.length === 0) return true;
    return includeKeywords.some((keyword) => paramNameLower.includes(keyword));
  };
}

/**
 * Check if a parameter name matches the filter dictionary rules.
 */
export function paramMatchesFilter(
  paramName: string,
  filterDictionary: FilterDictionary,
  isExplicitVectorParam = false,
): boolean {
  return makeParamFilter(filterDictionary)(paramName, isExplicitVectorParam);
}

/**
 * Get the color property names from the filter dictionary, with fallbacks.
 */
function getColorPropertyNames(filterDictionary: FilterDictionary): string[] {
  return (
    filterDictionary?.color_property_names || [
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
    ]
  );
}

interface ScanContext {
  fileName: string;
  relativePath: string;
  allParams: ColorParam[];
  colorNames: Set<string>;
  matchesFilter: (paramName: string, isExplicitVectorParam?: boolean) => boolean;
}

/**
 * Recursively search a nested object tree for color properties.
 * currentPath is mutated and restored; it is only copied when a color is found.
 */
function findColorsRecursive(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  currentObject: any,
  currentPath: (string | number)[],
  parentName: string,
  ctx: ScanContext,
): void {
  if (!currentObject || typeof currentObject !== "object") return;

  // Check 1: StructPropertyData of type LinearColor or Color
  const isLinearColorStruct =
    (currentObject.StructType === "LinearColor" || currentObject.StructType === "Color") &&
    currentObject.Value &&
    Array.isArray(currentObject.Value);

  if (isLinearColorStruct) {
    const colorValue = currentObject.Value[0]?.Value || currentObject.Value[0];
    if (colorValue && typeof colorValue.R !== "undefined") {
      const propName = currentObject.Name || "Color";
      const paramName = `${parentName} - ${propName}`;
      if (ctx.matchesFilter(paramName, false)) {
        const id = `${ctx.relativePath}-${parentName}-${propName}-${ctx.allParams.length}`;
        const valPath = currentObject.Value[0]?.Value
          ? [...currentPath, "Value", 0, "Value"]
          : [...currentPath, "Value", 0];
        const sanitizedRgba = {
          R: parseFloat(colorValue.R) || 0,
          G: parseFloat(colorValue.G) || 0,
          B: parseFloat(colorValue.B) || 0,
          A: parseFloat(colorValue.A) || 0,
        };
        ctx.allParams.push({
          id,
          fileName: ctx.fileName,
          paramName,
          path: valPath,
          rgba: sanitizedRgba,
          originalRgba: { ...sanitizedRgba },
          relativePath: ctx.relativePath,
        });
        return;
      }
    }
  }

  // Check 2: Direct property matching known color names
  if (
    ctx.colorNames.has(currentObject.Name) &&
    currentObject.Value &&
    typeof currentObject.Value.R !== "undefined"
  ) {
    const propName = currentObject.Name;
    const paramName = `${parentName} - ${propName}`;
    if (ctx.matchesFilter(paramName, false)) {
      const id = `${ctx.relativePath}-${parentName}-${propName}-${ctx.allParams.length}`;
      const valPath = [...currentPath, "Value"];
      const sanitizedRgba = {
        R: parseFloat(currentObject.Value.R) || 0,
        G: parseFloat(currentObject.Value.G) || 0,
        B: parseFloat(currentObject.Value.B) || 0,
        A: parseFloat(currentObject.Value.A) || 0,
      };
      ctx.allParams.push({
        id,
        fileName: ctx.fileName,
        paramName,
        path: valPath,
        rgba: sanitizedRgba,
        originalRgba: { ...sanitizedRgba },
        relativePath: ctx.relativePath,
      });
      return;
    }
  }

  // Recurse into children using push/pop to avoid array allocation per node
  if (Array.isArray(currentObject)) {
    for (let index = 0; index < currentObject.length; index++) {
      currentPath.push(index);
      findColorsRecursive(currentObject[index], currentPath, parentName, ctx);
      currentPath.pop();
    }
  } else {
    for (const key in currentObject) {
      if (!Object.prototype.hasOwnProperty.call(currentObject, key)) continue;
      if (key === "RawData" || key === "BulkData" || key === "Bytes") continue;
      currentPath.push(key);
      findColorsRecursive(currentObject[key], currentPath, parentName, ctx);
      currentPath.pop();
    }
  }
}

/**
 * Parse a JSON asset file and extract all color parameters.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function parseJsonAndExtractColors(
  json: any,
  fileName: string,
  relativePath: string,
  allParams: ColorParam[],
  filterDictionary: FilterDictionary,
  addDebugLog: (msg: string) => void,
): void {
  if (!json || !Array.isArray(json.Exports)) {
    return;
  }

  const ctx: ScanContext = {
    fileName,
    relativePath,
    allParams,
    colorNames: new Set(getColorPropertyNames(filterDictionary)),
    matchesFilter: makeParamFilter(filterDictionary),
  };

  json.Exports.forEach((exportItem: any, exportIndex: number) => {
    if (typeof exportItem?.Data === "string") {
      console.warn(`Skipping RawExport in export ${exportIndex} for ${fileName}`);
      addDebugLog?.(
        `Skipped RawExport JSON: ${fileName} (${exportItem?.ObjectName || `Export_${exportIndex}`})`,
      );
      return;
    }

    const exportData = exportItem?.Data;
    const parentName = exportItem?.ObjectName || `Export_${exportIndex}`;

    // FORMAT TYPE 1: Check for VectorParameterValues anywhere in export Data
    if (Array.isArray(exportData)) {
      const vectorParamIndex = exportData.findIndex((p: any) => p.Name === "VectorParameterValues");
      if (vectorParamIndex !== -1) {
        const vectorParamsArray = exportData[vectorParamIndex];
        if (Array.isArray(vectorParamsArray?.Value)) {
          vectorParamsArray.Value.forEach((param: any, paramIndex: number) => {
            const paramInfo = param?.Value?.find((p: any) => p.Name === "ParameterInfo");
            const paramName = paramInfo?.Value?.find((p: any) => p.Name === "Name")?.Value;

            if (paramName) {
              if (!ctx.matchesFilter(paramName, true)) return;

              const paramValueObjIndex = param?.Value?.findIndex(
                (p: any) => p.Name === "ParameterValue",
              );
              if (paramValueObjIndex !== -1) {
                const paramValueObj = param.Value[paramValueObjIndex];
                const linearColor = paramValueObj?.Value?.find(
                  (p: any) => p.Name === "ParameterValue",
                )?.Value;

                if (linearColor && typeof linearColor.R !== "undefined") {
                  const id = `${relativePath}-${paramName}-${exportIndex}-${paramIndex}`;
                  const path: (string | number)[] = [
                    "Exports",
                    exportIndex,
                    "Data",
                    vectorParamIndex,
                    "Value",
                    paramIndex,
                    "Value",
                    paramValueObjIndex,
                    "Value",
                    0,
                    "Value",
                  ];

                  const sanitizedRgba = {
                    R: parseFloat(linearColor.R) || 0,
                    G: parseFloat(linearColor.G) || 0,
                    B: parseFloat(linearColor.B) || 0,
                    A: parseFloat(linearColor.A) || 0,
                  };

                  allParams.push({
                    id,
                    fileName,
                    paramName,
                    path,
                    rgba: sanitizedRgba,
                    originalRgba: { ...sanitizedRgba },
                    relativePath,
                  });
                }
              }
            }
          });
        }
      }

      // Check remaining properties in this export's Data for any other LinearColor/Color properties
      exportData.forEach((prop: any, propIndex: number) => {
        if (prop.Name !== "VectorParameterValues") {
          findColorsRecursive(prop, ["Exports", exportIndex, "Data", propIndex], parentName, ctx);
        }
      });
    }

    // FORMAT TYPE 2: DataTableExport (RichText styles, etc.)
    if (
      exportItem?.$type === "UAssetAPI.ExportTypes.DataTableExport, UAssetAPI" &&
      Array.isArray(exportItem?.Table?.Data)
    ) {
      exportItem.Table.Data.forEach((row: any, rowIndex: number) => {
        const styleName = row.Name || `Row_${rowIndex}`;
        const rowPath = ["Exports", exportIndex, "Table", "Data", rowIndex, "Value"];
        findColorsRecursive(row.Value, rowPath, styleName, ctx);
      });
    }
  });

  console.debug(
    `[parseJsonAndExtractColors] Extracted ${allParams.length} params from ${fileName}`,
  );
}
