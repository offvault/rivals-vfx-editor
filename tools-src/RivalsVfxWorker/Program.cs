using System.Collections.Concurrent;
using System.Diagnostics;
using System.Drawing;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using UAssetAPI;
using UAssetAPI.ExportTypes;
using UAssetAPI.PropertyTypes.Objects;
using UAssetAPI.PropertyTypes.Structs;
using UAssetAPI.UnrealTypes;
using UAssetAPI.Unversioned;
using UAssetTool;
using UAssetTool.ZenPackage;

namespace RivalsVfxWorker;

public static class WorkerProgram
{
    private const string DefaultMarvelAesKey =
        "0C263D8C22DCB085894899C3A3796383E9BF9DE0CBFB08C9BF2DEF2E84F29D74";

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNameCaseInsensitive = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
    };

    // Persistent in-memory caches for warm worker sessions
    private static readonly object UsmapLock = new();
    private static string? _cachedUsmapPath;
    private static DateTime _cachedUsmapMtime;
    private static Usmap? _cachedUsmap;

    private static readonly object ZenLock = new();
    private static string? _cachedPaksDir;
    private static string? _cachedPaksFingerprint;
    private static FZenPackageContext? _cachedZenContext;
    private static List<ulong>? _cachedAllPackageIds;

    public static int Main(string[] args)
    {
        var utf8NoBom = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
        Console.InputEncoding = utf8NoBom;
        Console.OutputEncoding = utf8NoBom;

        // If CLI args are passed directly (legacy fallback), forward to UAssetTool.Program.Main
        if (args.Length > 0)
        {
            return UAssetTool.Program.Main(args).GetAwaiter().GetResult();
        }

        // Persistent interactive stdin/stdout worker loop
        while (true)
        {
            string? line = Console.ReadLine();
            if (line == null) break;
            line = line.TrimStart('\uFEFF');
            if (string.IsNullOrWhiteSpace(line)) continue;

            object response;
            try
            {
                using var doc = JsonDocument.Parse(line);
                var root = doc.RootElement;
                string action = root.TryGetProperty("action", out var actEl)
                    ? (actEl.GetString()?.ToLowerInvariant() ?? "")
                    : "";

                response = action switch
                {
                    "ping" => new WorkerResponse { Success = true, Message = "pong" },
                    "extract_iostore_cached" => HandleExtractIoStoreCached(root),
                    "extract_vfx_params" => HandleExtractVfxParams(root),
                    "patch_vfx_assets" => HandlePatchVfxAssets(root),
                    "invalidate_caches" => HandleInvalidateCaches(),
                    _ => ForwardToUAssetTool(line)
                };
            }
            catch (Exception ex)
            {
                response = new WorkerResponse
                {
                    Success = false,
                    Message = $"Worker error: {ex.Message}"
                };
            }

            string outJson = JsonSerializer.Serialize(response, JsonOpts);
            Console.WriteLine(outJson);
            Console.Out.Flush();
        }

        DisposeCachedZen();
        return 0;
    }

    private static UAssetResponse ForwardToUAssetTool(string rawJson)
    {
        var req = JsonSerializer.Deserialize<UAssetRequest>(rawJson, JsonOpts);
        if (req == null)
        {
            return new UAssetResponse { Success = false, Message = "Invalid JSON request" };
        }
        return UAssetTool.Program.ProcessRequest(req);
    }

    private static WorkerResponse HandleInvalidateCaches()
    {
        lock (UsmapLock)
        {
            _cachedUsmap = null;
            _cachedUsmapPath = null;
        }
        DisposeCachedZen();
        return new WorkerResponse { Success = true, Message = "Worker caches cleared" };
    }

    private static void DisposeCachedZen()
    {
        lock (ZenLock)
        {
            _cachedZenContext?.Dispose();
            _cachedZenContext = null;
            _cachedPaksDir = null;
            _cachedPaksFingerprint = null;
            _cachedAllPackageIds = null;
        }
    }

    private static Usmap? GetCachedUsmap(string? usmapPath)
    {
        if (string.IsNullOrEmpty(usmapPath) || !File.Exists(usmapPath))
            return null;

        var mtime = File.GetLastWriteTimeUtc(usmapPath);
        lock (UsmapLock)
        {
            if (_cachedUsmap != null &&
                string.Equals(_cachedUsmapPath, usmapPath, StringComparison.OrdinalIgnoreCase) &&
                _cachedUsmapMtime == mtime)
            {
                return _cachedUsmap;
            }

            var loaded = UAssetTool.Program.LoadMappings(usmapPath);
            _cachedUsmap = loaded;
            _cachedUsmapPath = usmapPath;
            _cachedUsmapMtime = mtime;
            return loaded;
        }
    }

    private static string ComputePaksFingerprint(string gamePaks)
    {
        var utocs = Directory.GetFiles(gamePaks, "*.utoc", SearchOption.TopDirectoryOnly)
            .OrderBy(f => f, StringComparer.OrdinalIgnoreCase);
        var sb = new StringBuilder();
        foreach (var f in utocs)
        {
            var fi = new FileInfo(f);
            sb.Append(fi.Name).Append(':').Append(fi.Length).Append(':')
              .Append(fi.LastWriteTimeUtc.Ticks).Append('|');
        }
        return sb.ToString();
    }

    private static (FZenPackageContext Context, List<ulong> PackageIds, bool CacheHit) GetOrLoadZenContext(
        string gamePaks, string aesKey)
    {
        string fp = ComputePaksFingerprint(gamePaks);
        lock (ZenLock)
        {
            if (_cachedZenContext != null &&
                _cachedAllPackageIds != null &&
                string.Equals(_cachedPaksDir, gamePaks, StringComparison.OrdinalIgnoreCase) &&
                _cachedPaksFingerprint == fp)
            {
                return (_cachedZenContext, _cachedAllPackageIds, true);
            }

            _cachedZenContext?.Dispose();
            var ctx = new FZenPackageContext();
            ctx.SetAesKey(aesKey);

            string globalPath = Path.Combine(gamePaks, "global.utoc");
            if (File.Exists(globalPath))
            {
                ctx.LoadContainer(globalPath);
                ctx.LoadScriptObjectsFromContainer(0);
            }

            var utocFiles = Directory.GetFiles(gamePaks, "*.utoc", SearchOption.TopDirectoryOnly)
                .Where(f => !f.EndsWith("global.utoc", StringComparison.OrdinalIgnoreCase))
                .OrderBy(f => f, StringComparer.OrdinalIgnoreCase)
                .ToList();

            foreach (var utocFile in utocFiles)
            {
                try { ctx.LoadContainer(utocFile); }
                catch (Exception ex)
                {
                    Console.Error.WriteLine($"[RivalsVfxWorker] Warning loading {Path.GetFileName(utocFile)}: {ex.Message}");
                }
            }

            var allIds = new List<ulong>();
            for (int i = 0; i < ctx.ContainerCount; i++)
            {
                allIds.AddRange(ctx.GetPackageIdsFromContainer(i));
            }

            _cachedZenContext = ctx;
            _cachedPaksDir = gamePaks;
            _cachedPaksFingerprint = fp;
            _cachedAllPackageIds = allIds;
            return (ctx, allIds, false);
        }
    }

    private static string ResolveVfsOutputPath(FZenPackageContext context, ulong packageId, string packageName)
    {
        string? containerPath = context.GetContainerPath(packageId);
        string relPath;

        if (!string.IsNullOrEmpty(containerPath) &&
            containerPath.Contains("/Content/", StringComparison.OrdinalIgnoreCase))
        {
            relPath = containerPath;
        }
        else
        {
            relPath = packageName;
            if (relPath.Contains("/../"))
            {
                string tempRoot = Path.GetTempPath();
                string tempPath = Path.Combine(tempRoot, relPath.TrimStart('/').Replace('/', Path.DirectorySeparatorChar));
                string resolved = Path.GetFullPath(tempPath);
                relPath = resolved.Substring(tempRoot.Length).Replace(Path.DirectorySeparatorChar, '/');
                if (!relPath.StartsWith("/")) relPath = "/" + relPath;
                int contentIdx = relPath.IndexOf("/Content/", StringComparison.OrdinalIgnoreCase);
                if (contentIdx >= 0)
                    relPath = "/Game" + relPath.Substring(contentIdx + "/Content".Length);
            }

            string? mounted = context.ResolveMountToVfsPath(relPath);
            if (!string.IsNullOrEmpty(mounted))
                relPath = mounted;
            else if (relPath.StartsWith("/Engine/", StringComparison.OrdinalIgnoreCase))
                relPath = "Engine/Content/" + relPath.Substring(8);
            else if (!string.IsNullOrEmpty(containerPath))
                relPath = containerPath;
            else
            {
                string p = VfsPath.StripMountPrefix(relPath);
                if (p.StartsWith("/Game/")) p = "Marvel/Content" + p.Substring(5);
                else if (p.StartsWith("Game/")) p = "Marvel/Content/" + p.Substring(5);
                relPath = p.TrimStart('/');
            }
        }

        relPath = relPath.TrimStart('/').Replace('/', Path.DirectorySeparatorChar);
        if (!relPath.EndsWith(".uasset", StringComparison.OrdinalIgnoreCase) &&
            !relPath.EndsWith(".umap", StringComparison.OrdinalIgnoreCase))
        {
            relPath += ".uasset";
        }
        return relPath;
    }

    private static WorkerResponse HandleExtractIoStoreCached(JsonElement root)
    {
        string? gamePaks = GetString(root, "game_paks");
        string? outputPath = GetString(root, "output_path");
        string? modPath = GetString(root, "mod_path");
        string aesKey = GetString(root, "aes_key") ?? DefaultMarvelAesKey;
        bool withDeps = GetBool(root, "with_deps", false);
        var filterPatterns = GetStringList(root, "filter_patterns");
        var excludePatterns = GetStringList(root, "exclude_patterns");

        if (string.IsNullOrEmpty(gamePaks) || !Directory.Exists(gamePaks))
            return new WorkerResponse { Success = false, Message = $"Game Paks directory not found: {gamePaks}" };
        if (string.IsNullOrEmpty(outputPath))
            return new WorkerResponse { Success = false, Message = "output_path is required" };

        // Mod extraction mutates priority containers, so route via UAssetTool's isolated fresh context
        if (!string.IsNullOrEmpty(modPath))
        {
            var req = new UAssetRequest
            {
                Action = "extract_iostore_legacy",
                GamePaks = gamePaks,
                ModPath = modPath,
                OutputPath = outputPath,
                FilterPatterns = filterPatterns,
                AesKey = aesKey,
                WithDeps = withDeps
            };
            var res = UAssetTool.Program.ProcessRequest(req);
            return new WorkerResponse { Success = res.Success, Message = res.Message, Data = res.Data };
        }

        var sw = Stopwatch.StartNew();
        Directory.CreateDirectory(outputPath);

        var (context, allPackageIds, cacheHit) = GetOrLoadZenContext(gamePaks, aesKey);
        var loadMs = sw.ElapsedMilliseconds;

        List<ulong> packagesToExtract;
        if (filterPatterns != null && filterPatterns.Count > 0)
        {
            var exactIds = new HashSet<ulong>();
            var partialPatterns = new List<string>();
            foreach (var pattern in filterPatterns)
            {
                if (context.FindPackageIdByVfsPath(context.ResolveMountToVfsPath(pattern) ?? pattern) is ulong exactId)
                    exactIds.Add(exactId);
                else
                    partialPatterns.Add(pattern);
            }

            packagesToExtract = allPackageIds
                .Where(id => exactIds.Contains(id) || partialPatterns.Any(p => context.PathMatchesFilter(id, p)))
                .ToList();
        }
        else
        {
            packagesToExtract = new List<ulong>(allPackageIds);
        }

        if (excludePatterns != null && excludePatterns.Count > 0)
        {
            packagesToExtract = packagesToExtract
                .Where(id =>
                {
                    string? path = context.GetPackagePath(id) ?? context.GetContainerPath(id);
                    if (string.IsNullOrEmpty(path)) return true;
                    foreach (var ex in excludePatterns)
                    {
                        if (path.Contains(ex, StringComparison.OrdinalIgnoreCase))
                            return false;
                    }
                    return true;
                })
                .ToList();
        }

        int converted = 0;
        int failed = 0;
        var extractedFiles = new List<string>(packagesToExtract.Count);
        var extractedPackages = new HashSet<ulong>();

        List<ulong> ExtractOne(ulong packageId, bool isDependency)
        {
            var imports = new List<ulong>();
            if (!extractedPackages.Add(packageId)) return imports;

            string? fullPath = context.GetPackagePath(packageId);
            var cached = context.GetCachedPackage(packageId);
            if (cached == null)
            {
                if (!isDependency) failed++;
                return imports;
            }

            string packageName = !string.IsNullOrEmpty(fullPath) ? fullPath : cached.Header.PackageName();
            try
            {
                var converter = new ZenToLegacyConverter(context, packageId);
                var legacyBundle = converter.Convert();
                if (withDeps) imports.AddRange(converter.GetImportedPackageIds());

                string relPath = ResolveVfsOutputPath(context, packageId, packageName);
                string outputAssetPath = Path.Combine(outputPath, relPath);
                string? outputAssetDir = Path.GetDirectoryName(outputAssetPath);
                if (!string.IsNullOrEmpty(outputAssetDir))
                    Directory.CreateDirectory(outputAssetDir);

                File.WriteAllBytes(outputAssetPath, legacyBundle.AssetData);
                if (legacyBundle.ExportsData != null && legacyBundle.ExportsData.Length > 0)
                {
                    string uexpPath = Path.ChangeExtension(outputAssetPath, ".uexp");
                    File.WriteAllBytes(uexpPath, legacyBundle.ExportsData);
                }
                if (legacyBundle.BulkData != null && legacyBundle.BulkData.Length > 0)
                {
                    string ubulkPath = Path.ChangeExtension(outputAssetPath, ".ubulk");
                    File.WriteAllBytes(ubulkPath, legacyBundle.BulkData);
                }

                extractedFiles.Add(relPath.Replace('\\', '/'));
                converted++;
            }
            catch
            {
                failed++;
            }
            return imports;
        }

        var pendingDeps = new HashSet<ulong>();
        foreach (var pkgId in packagesToExtract)
        {
            foreach (var imp in ExtractOne(pkgId, false))
            {
                if (!extractedPackages.Contains(imp))
                    pendingDeps.Add(imp);
            }
        }

        if (withDeps && pendingDeps.Count > 0)
        {
            while (pendingDeps.Count > 0)
            {
                var batch = pendingDeps.ToList();
                pendingDeps.Clear();
                foreach (var depId in batch)
                {
                    foreach (var imp in ExtractOne(depId, true))
                    {
                        if (!extractedPackages.Contains(imp))
                            pendingDeps.Add(imp);
                    }
                }
            }
        }

        sw.Stop();
        return new WorkerResponse
        {
            Success = converted > 0 || failed == 0,
            Message = $"Extracted {converted} packages in {sw.ElapsedMilliseconds}ms (context_cache_hit={cacheHit}, load={loadMs}ms, failed={failed})",
            Data = new Dictionary<string, object?>
            {
                ["extracted_count"] = converted,
                ["failed_count"] = failed,
                ["context_cache_hit"] = cacheHit,
                ["elapsed_ms"] = sw.ElapsedMilliseconds,
                ["files"] = extractedFiles
            }
        };
    }

    // =========================================================================
    // ZERO-DOUBLE-JSON SURGICAL VFX PARAMETER EXTRACTION
    // =========================================================================

    private sealed class FilterMatcher
    {
        private readonly string[] _include;
        private readonly string[] _exclude;
        public readonly HashSet<string> ColorPropertyNames;

        public FilterMatcher(JsonElement? dictEl)
        {
            var inc = new List<string>();
            var exc = new List<string>();
            var names = new HashSet<string>(StringComparer.Ordinal);

            if (dictEl.HasValue && dictEl.Value.ValueKind == JsonValueKind.Object)
            {
                if (dictEl.Value.TryGetProperty("include_keywords", out var incEl) && incEl.ValueKind == JsonValueKind.Array)
                {
                    foreach (var item in incEl.EnumerateArray())
                    {
                        var s = item.GetString()?.ToLowerInvariant();
                        if (!string.IsNullOrEmpty(s)) inc.Add(s);
                    }
                }
                if (dictEl.Value.TryGetProperty("exclude_keywords", out var excEl) && excEl.ValueKind == JsonValueKind.Array)
                {
                    foreach (var item in excEl.EnumerateArray())
                    {
                        var s = item.GetString()?.ToLowerInvariant();
                        if (!string.IsNullOrEmpty(s)) exc.Add(s);
                    }
                }
                if (dictEl.Value.TryGetProperty("color_property_names", out var cpEl) && cpEl.ValueKind == JsonValueKind.Array)
                {
                    foreach (var item in cpEl.EnumerateArray())
                    {
                        var s = item.GetString();
                        if (!string.IsNullOrEmpty(s)) names.Add(s);
                    }
                }
            }

            if (names.Count == 0)
            {
                foreach (var n in new[]
                {
                    "ColorAndOpacity", "SpecifiedColor", "BaseColor", "HighlightColor",
                    "FontTopColor", "FontButtomColor", "VectorParameter", "ShadowColor",
                    "ContentColor", "OutlineColor", "Color", "TextColor", "BackgroundColor"
                })
                {
                    names.Add(n);
                }
            }

            _include = inc.ToArray();
            _exclude = exc.ToArray();
            ColorPropertyNames = names;
        }

        public bool Matches(string paramName, bool isExplicitVectorParam)
        {
            string lower = (paramName ?? "").ToLowerInvariant();
            for (int i = 0; i < _exclude.Length; i++)
            {
                if (lower.Contains(_exclude[i], StringComparison.Ordinal))
                    return false;
            }
            if (isExplicitVectorParam) return true;
            if (_include.Length == 0) return true;
            for (int i = 0; i < _include.Length; i++)
            {
                if (lower.Contains(_include[i], StringComparison.Ordinal))
                    return true;
            }
            return false;
        }
    }

    private sealed class ExtractedParamDto
    {
        [JsonPropertyName("id")] public string Id { get; set; } = "";
        [JsonPropertyName("fileName")] public string FileName { get; set; } = "";
        [JsonPropertyName("paramName")] public string ParamName { get; set; } = "";
        [JsonPropertyName("path")] public List<object> Path { get; set; } = new();
        [JsonPropertyName("rgba")] public RgbaDto Rgba { get; set; } = new();
        [JsonPropertyName("originalRgba")] public RgbaDto OriginalRgba { get; set; } = new();
        [JsonPropertyName("relativePath")] public string RelativePath { get; set; } = "";
    }

    private sealed class RgbaDto
    {
        [JsonPropertyName("R")] public double R { get; set; }
        [JsonPropertyName("G")] public double G { get; set; }
        [JsonPropertyName("B")] public double B { get; set; }
        [JsonPropertyName("A")] public double A { get; set; }
    }

    private static WorkerResponse HandleExtractVfxParams(JsonElement root)
    {
        var filePaths = GetStringList(root, "file_paths");
        string? basePath = GetString(root, "base_path");
        string? usmapPath = GetString(root, "usmap_path");
        JsonElement? filterDictEl = root.TryGetProperty("filter_dictionary", out var fd) ? fd : null;

        if (filePaths == null || filePaths.Count == 0)
            return new WorkerResponse { Success = false, Message = "file_paths is required" };

        var sw = Stopwatch.StartNew();
        var mappings = GetCachedUsmap(usmapPath);
        var matcher = new FilterMatcher(filterDictEl);

        // Preserve deterministic ordering across parallel extraction by indexing per-file slots
        var perFileParams = new List<ExtractedParamDto>[filePaths.Count];
        var perFileRelPaths = new string[filePaths.Count];
        var errors = new ConcurrentBag<string>();
        int parsedFiles = 0;

        Parallel.For(0, filePaths.Count, new ParallelOptions { MaxDegreeOfParallelism = Environment.ProcessorCount }, idx =>
        {
            string fp = filePaths[idx];
            string relPath = !string.IsNullOrEmpty(basePath)
                ? Path.GetRelativePath(basePath, fp).Replace('\\', '/')
                : Path.GetFileName(fp);
            // Match legacy relativePath suffix convention (.json or .uasset stem)
            string relJsonLike = Path.ChangeExtension(relPath, ".json").Replace('\\', '/');
            string fileName = Path.GetFileName(relJsonLike);
            perFileRelPaths[idx] = relPath;

            try
            {
                var asset = UAssetTool.Program.LoadAssetWithMappings(fp, mappings);
                var found = ExtractColorsFromAsset(asset, fileName, relJsonLike, matcher);
                perFileParams[idx] = found;
                Interlocked.Increment(ref parsedFiles);
            }
            catch (Exception ex)
            {
                perFileParams[idx] = new List<ExtractedParamDto>(0);
                errors.Add($"{Path.GetFileName(fp)}: {ex.Message}");
            }
        });

        var allParams = new List<ExtractedParamDto>();
        var activeFiles = new List<string>();
        var emptyFiles = new List<string>();

        for (int i = 0; i < filePaths.Count; i++)
        {
            var list = perFileParams[i];
            if (list != null && list.Count > 0)
            {
                allParams.AddRange(list);
                activeFiles.Add(filePaths[i]);
            }
            else
            {
                emptyFiles.Add(filePaths[i]);
            }
        }

        sw.Stop();
        return new WorkerResponse
        {
            Success = true,
            Message = $"Extracted {allParams.Count} color params from {activeFiles.Count}/{filePaths.Count} assets in {sw.ElapsedMilliseconds}ms ({emptyFiles.Count} empty)",
            Data = new Dictionary<string, object?>
            {
                ["params"] = allParams,
                ["active_files"] = activeFiles,
                ["empty_files"] = emptyFiles,
                ["parsed_files"] = parsedFiles,
                ["elapsed_ms"] = sw.ElapsedMilliseconds,
                ["errors"] = errors.IsEmpty ? null : errors.ToList()
            }
        };
    }

    private static List<ExtractedParamDto> ExtractColorsFromAsset(
        UAsset asset, string fileName, string relativePath, FilterMatcher matcher)
    {
        var results = new List<ExtractedParamDto>();
        if (asset.Exports == null) return results;

        for (int exportIndex = 0; exportIndex < asset.Exports.Count; exportIndex++)
        {
            var export = asset.Exports[exportIndex];
            if (export is RawExport) continue;

            string parentName = export.ObjectName?.ToString() ?? $"Export_{exportIndex}";

            if (export is NormalExport normalExport && normalExport.Data != null)
            {
                int vectorParamIndex = -1;
                for (int i = 0; i < normalExport.Data.Count; i++)
                {
                    if (normalExport.Data[i].Name?.ToString() == "VectorParameterValues")
                    {
                        vectorParamIndex = i;
                        break;
                    }
                }

                if (vectorParamIndex >= 0 && normalExport.Data[vectorParamIndex] is ArrayPropertyData vecArr && vecArr.Value != null)
                {
                    for (int paramIndex = 0; paramIndex < vecArr.Value.Length; paramIndex++)
                    {
                        if (vecArr.Value[paramIndex] is not StructPropertyData paramStruct || paramStruct.Value == null)
                            continue;

                        string? paramName = null;
                        int paramValueObjIndex = -1;
                        StructPropertyData? paramValueObj = null;

                        for (int k = 0; k < paramStruct.Value.Count; k++)
                        {
                            var field = paramStruct.Value[k];
                            string? fname = field.Name?.ToString();
                            if (fname == "ParameterInfo" && field is StructPropertyData infoStruct && infoStruct.Value != null)
                            {
                                foreach (var sub in infoStruct.Value)
                                {
                                    if (sub.Name?.ToString() == "Name" && sub is NamePropertyData nameProp)
                                    {
                                        paramName = nameProp.Value?.ToString();
                                        break;
                                    }
                                }
                            }
                            else if (fname == "ParameterValue" && field is StructPropertyData valStruct)
                            {
                                paramValueObjIndex = k;
                                paramValueObj = valStruct;
                            }
                        }

                        if (!string.IsNullOrEmpty(paramName) &&
                            matcher.Matches(paramName, isExplicitVectorParam: true) &&
                            paramValueObj != null &&
                            paramValueObj.Value != null &&
                            paramValueObj.Value.Count > 0 &&
                            TryExtractRgba(paramValueObj.Value[0], out var rgba))
                        {
                            var path = new List<object>
                            {
                                "Exports", exportIndex, "Data", vectorParamIndex,
                                "Value", paramIndex, "Value", paramValueObjIndex,
                                "Value", 0, "Value"
                            };
                            results.Add(new ExtractedParamDto
                            {
                                Id = $"{relativePath}-{paramName}-{exportIndex}-{paramIndex}",
                                FileName = fileName,
                                ParamName = paramName,
                                Path = path,
                                Rgba = rgba,
                                OriginalRgba = new RgbaDto { R = rgba.R, G = rgba.G, B = rgba.B, A = rgba.A },
                                RelativePath = relativePath
                            });
                        }
                    }
                }

                for (int propIndex = 0; propIndex < normalExport.Data.Count; propIndex++)
                {
                    if (propIndex == vectorParamIndex) continue;
                    var path = new List<object> { "Exports", exportIndex, "Data", propIndex };
                    FindColorsRecursive(normalExport.Data[propIndex], path, parentName, fileName, relativePath, matcher, results);
                }
            }

            if (export is DataTableExport dt && dt.Table?.Data != null)
            {
                for (int rowIndex = 0; rowIndex < dt.Table.Data.Count; rowIndex++)
                {
                    var row = dt.Table.Data[rowIndex];
                    string styleName = row.Name?.ToString() ?? $"Row_{rowIndex}";
                    if (row.Value == null) continue;
                    for (int fIdx = 0; fIdx < row.Value.Count; fIdx++)
                    {
                        var path = new List<object> { "Exports", exportIndex, "Table", "Data", rowIndex, "Value", fIdx };
                        FindColorsRecursive(row.Value[fIdx], path, styleName, fileName, relativePath, matcher, results);
                    }
                }
            }
        }

        return results;
    }

    private static bool TryExtractRgba(PropertyData prop, out RgbaDto rgba)
    {
        if (prop is LinearColorPropertyData lc)
        {
            rgba = new RgbaDto
            {
                R = SanitizeFloat(lc.Value.R),
                G = SanitizeFloat(lc.Value.G),
                B = SanitizeFloat(lc.Value.B),
                A = SanitizeFloat(lc.Value.A)
            };
            return true;
        }
        if (prop is ColorPropertyData c)
        {
            rgba = new RgbaDto
            {
                R = c.Value.R,
                G = c.Value.G,
                B = c.Value.B,
                A = c.Value.A
            };
            return true;
        }
        rgba = default!;
        return false;
    }

    private static double SanitizeFloat(float v) => float.IsNaN(v) || float.IsInfinity(v) ? 0.0 : v;

    private static void FindColorsRecursive(
        PropertyData prop,
        List<object> currentPath,
        string parentName,
        string fileName,
        string relativePath,
        FilterMatcher matcher,
        List<ExtractedParamDto> results)
    {
        if (prop == null) return;

        // Check 1: StructPropertyData of type LinearColor or Color
        if (prop is StructPropertyData sp)
        {
            string? structType = sp.StructType?.ToString();
            if ((structType == "LinearColor" || structType == "Color") &&
                sp.Value != null && sp.Value.Count > 0 &&
                TryExtractRgba(sp.Value[0], out var rgba))
            {
                string propName = sp.Name?.ToString() ?? "Color";
                string paramName = $"{parentName} - {propName}";
                if (matcher.Matches(paramName, isExplicitVectorParam: false))
                {
                    var valPath = new List<object>(currentPath) { "Value", 0, "Value" };
                    results.Add(new ExtractedParamDto
                    {
                        Id = $"{relativePath}-{parentName}-{propName}-{results.Count}",
                        FileName = fileName,
                        ParamName = paramName,
                        Path = valPath,
                        Rgba = rgba,
                        OriginalRgba = new RgbaDto { R = rgba.R, G = rgba.G, B = rgba.B, A = rgba.A },
                        RelativePath = relativePath
                    });
                    return;
                }
            }

            if (sp.Value != null)
            {
                currentPath.Add("Value");
                for (int i = 0; i < sp.Value.Count; i++)
                {
                    currentPath.Add(i);
                    FindColorsRecursive(sp.Value[i], currentPath, parentName, fileName, relativePath, matcher, results);
                    currentPath.RemoveAt(currentPath.Count - 1);
                }
                currentPath.RemoveAt(currentPath.Count - 1);
            }
            return;
        }

        // Check 2: Direct LinearColorPropertyData / ColorPropertyData matching color_property_names
        string pName = prop.Name?.ToString() ?? "";
        if (matcher.ColorPropertyNames.Contains(pName) && TryExtractRgba(prop, out var directRgba))
        {
            string paramName = $"{parentName} - {pName}";
            if (matcher.Matches(paramName, isExplicitVectorParam: false))
            {
                var valPath = new List<object>(currentPath) { "Value" };
                results.Add(new ExtractedParamDto
                {
                    Id = $"{relativePath}-{parentName}-{pName}-{results.Count}",
                    FileName = fileName,
                    ParamName = paramName,
                    Path = valPath,
                    Rgba = directRgba,
                    OriginalRgba = new RgbaDto { R = directRgba.R, G = directRgba.G, B = directRgba.B, A = directRgba.A },
                    RelativePath = relativePath
                });
                return;
            }
        }

        // Recurse into arrays & maps
        if (prop is ArrayPropertyData arr && arr.Value != null)
        {
            currentPath.Add("Value");
            for (int i = 0; i < arr.Value.Length; i++)
            {
                currentPath.Add(i);
                FindColorsRecursive(arr.Value[i], currentPath, parentName, fileName, relativePath, matcher, results);
                currentPath.RemoveAt(currentPath.Count - 1);
            }
            currentPath.RemoveAt(currentPath.Count - 1);
        }
        else if (prop is MapPropertyData map && map.Value != null)
        {
            currentPath.Add("Value");
            int idx = 0;
            foreach (var kv in map.Value)
            {
                currentPath.Add(idx);
                currentPath.Add(1); // value side of [key, value]
                FindColorsRecursive(kv.Value, currentPath, parentName, fileName, relativePath, matcher, results);
                currentPath.RemoveAt(currentPath.Count - 1);
                currentPath.RemoveAt(currentPath.Count - 1);
                idx++;
            }
            currentPath.RemoveAt(currentPath.Count - 1);
        }
    }

    // =========================================================================
    // ZERO-DOUBLE-JSON SURGICAL IN-PLACE UASSET PATCHING
    // =========================================================================

    private sealed class AssetPatchJob
    {
        [JsonPropertyName("source_uasset")] public string SourceUasset { get; set; } = "";
        [JsonPropertyName("output_uasset")] public string OutputUasset { get; set; } = "";
        [JsonPropertyName("dump_json_path")] public string? DumpJsonPath { get; set; }
        [JsonPropertyName("edits")] public List<ParamEditDto> Edits { get; set; } = new();
    }

    private sealed class ParamEditDto
    {
        [JsonPropertyName("path")] public List<JsonElement> Path { get; set; } = new();
        [JsonPropertyName("rgba")] public RgbaDto Rgba { get; set; } = new();
    }

    private static WorkerResponse HandlePatchVfxAssets(JsonElement root)
    {
        string? usmapPath = GetString(root, "usmap_path");
        if (!root.TryGetProperty("jobs", out var jobsEl) || jobsEl.ValueKind != JsonValueKind.Array)
            return new WorkerResponse { Success = false, Message = "jobs array is required" };

        var jobs = JsonSerializer.Deserialize<List<AssetPatchJob>>(jobsEl.GetRawText(), JsonOpts);
        if (jobs == null || jobs.Count == 0)
            return new WorkerResponse { Success = false, Message = "jobs array is empty" };

        var sw = Stopwatch.StartNew();
        var mappings = GetCachedUsmap(usmapPath);

        int succeeded = 0;
        int failed = 0;
        int totalParamsPatched = 0;
        var errors = new ConcurrentBag<string>();

        Parallel.ForEach(jobs, new ParallelOptions { MaxDegreeOfParallelism = Environment.ProcessorCount }, job =>
        {
            try
            {
                var asset = UAssetTool.Program.LoadAssetWithMappings(job.SourceUasset, mappings);
                int patchedHere = 0;

                foreach (var edit in job.Edits)
                {
                    if (ApplyEditPath(asset, edit.Path, edit.Rgba))
                    {
                        patchedHere++;
                    }
                }

                string? outDir = Path.GetDirectoryName(job.OutputUasset);
                if (!string.IsNullOrEmpty(outDir))
                    Directory.CreateDirectory(outDir);

                asset.FilePath = Path.GetFullPath(job.OutputUasset);
                asset.Write(job.OutputUasset);

                if (!string.IsNullOrEmpty(job.DumpJsonPath))
                {
                    string? dumpDir = Path.GetDirectoryName(job.DumpJsonPath);
                    if (!string.IsNullOrEmpty(dumpDir))
                        Directory.CreateDirectory(dumpDir);
                    File.WriteAllText(job.DumpJsonPath, asset.SerializeJson(Newtonsoft.Json.Formatting.Indented), Encoding.UTF8);
                }

                Interlocked.Add(ref totalParamsPatched, patchedHere);
                Interlocked.Increment(ref succeeded);
            }
            catch (Exception ex)
            {
                errors.Add($"{Path.GetFileName(job.SourceUasset)}: {ex.Message}");
                Interlocked.Increment(ref failed);
            }
        });

        sw.Stop();
        return new WorkerResponse
        {
            Success = failed == 0,
            Message = $"Patched {succeeded}/{jobs.Count} assets ({totalParamsPatched} params) in {sw.ElapsedMilliseconds}ms",
            Data = new Dictionary<string, object?>
            {
                ["succeeded"] = succeeded,
                ["failed"] = failed,
                ["patched_params"] = totalParamsPatched,
                ["elapsed_ms"] = sw.ElapsedMilliseconds,
                ["errors"] = errors.IsEmpty ? null : errors.ToList()
            }
        };
    }

    private static bool ApplyEditPath(UAsset asset, List<JsonElement> path, RgbaDto rgba)
    {
        if (path == null || path.Count < 4) return false;
        if (path[0].GetString() != "Exports") return false;

        int exportIdx = path[1].GetInt32();
        if (exportIdx < 0 || exportIdx >= asset.Exports.Count) return false;
        var export = asset.Exports[exportIdx];

        PropertyData? current = null;
        int cursor;

        string rootKind = path[2].GetString() ?? "";
        if (rootKind == "Data" && export is NormalExport ne && ne.Data != null)
        {
            int propIdx = path[3].GetInt32();
            if (propIdx < 0 || propIdx >= ne.Data.Count) return false;
            current = ne.Data[propIdx];
            cursor = 4;
        }
        else if (rootKind == "Table" && export is DataTableExport dt && dt.Table?.Data != null && path.Count >= 7)
        {
            // ["Exports", exportIdx, "Table", "Data", rowIdx, "Value", fieldIdx, ...]
            int rowIdx = path[4].GetInt32();
            int fieldIdx = path[6].GetInt32();
            if (rowIdx < 0 || rowIdx >= dt.Table.Data.Count) return false;
            var row = dt.Table.Data[rowIdx];
            if (row.Value == null || fieldIdx < 0 || fieldIdx >= row.Value.Count) return false;
            current = row.Value[fieldIdx];
            cursor = 7;
        }
        else
        {
            return false;
        }

        // Walk remaining path tokens until we land on LinearColorPropertyData or ColorPropertyData
        while (current != null && cursor < path.Count)
        {
            if (current is LinearColorPropertyData lc)
            {
                lc.Value = new FLinearColor((float)rgba.R, (float)rgba.G, (float)rgba.B, (float)rgba.A);
                return true;
            }
            if (current is ColorPropertyData cp)
            {
                byte ClampByte(double v) => (byte)Math.Clamp(Math.Round(v), 0, 255);
                cp.Value = Color.FromArgb(ClampByte(rgba.A), ClampByte(rgba.R), ClampByte(rgba.G), ClampByte(rgba.B));
                return true;
            }

            string? segStr = path[cursor].ValueKind == JsonValueKind.String ? path[cursor].GetString() : null;
            if (segStr == "Value")
            {
                cursor++;
                if (cursor >= path.Count) break;
                int idx = path[cursor].GetInt32();
                cursor++;

                if (current is StructPropertyData sp && sp.Value != null && idx >= 0 && idx < sp.Value.Count)
                {
                    current = sp.Value[idx];
                }
                else if (current is ArrayPropertyData arr && arr.Value != null && idx >= 0 && idx < arr.Value.Length)
                {
                    current = arr.Value[idx];
                }
                else if (current is MapPropertyData map && map.Value != null && idx >= 0 && idx < map.Value.Count)
                {
                    int side = cursor < path.Count && path[cursor].ValueKind == JsonValueKind.Number
                        ? path[cursor].GetInt32()
                        : 1;
                    if (cursor < path.Count && path[cursor].ValueKind == JsonValueKind.Number) cursor++;
                    var entry = map.Value.ElementAt(idx);
                    current = side == 0 ? entry.Key : entry.Value;
                }
                else
                {
                    return false;
                }
            }
            else
            {
                return false;
            }
        }

        if (current is LinearColorPropertyData finalLc)
        {
            finalLc.Value = new FLinearColor((float)rgba.R, (float)rgba.G, (float)rgba.B, (float)rgba.A);
            return true;
        }
        if (current is ColorPropertyData finalCp)
        {
            byte ClampByte(double v) => (byte)Math.Clamp(Math.Round(v), 0, 255);
            finalCp.Value = Color.FromArgb(ClampByte(rgba.A), ClampByte(rgba.R), ClampByte(rgba.G), ClampByte(rgba.B));
            return true;
        }
        return false;
    }

    private static string? GetString(JsonElement obj, string prop) =>
        obj.TryGetProperty(prop, out var el) && el.ValueKind == JsonValueKind.String ? el.GetString() : null;

    private static bool GetBool(JsonElement obj, string prop, bool fallback) =>
        obj.TryGetProperty(prop, out var el) && (el.ValueKind == JsonValueKind.True || el.ValueKind == JsonValueKind.False)
            ? el.GetBoolean()
            : fallback;

    private static List<string>? GetStringList(JsonElement obj, string prop)
    {
        if (!obj.TryGetProperty(prop, out var el) || el.ValueKind != JsonValueKind.Array) return null;
        var list = new List<string>();
        foreach (var item in el.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.String && item.GetString() is string s)
                list.Add(s);
        }
        return list;
    }

    private sealed class WorkerResponse
    {
        [JsonPropertyName("success")] public bool Success { get; set; }
        [JsonPropertyName("message")] public string Message { get; set; } = "";
        [JsonPropertyName("data")] public object? Data { get; set; }
    }
}
