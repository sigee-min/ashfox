/**
 * C# VFX blend pass: maps each `.vfx.json` element/burst blend mode onto the imported glTF
 * materials (named by the shared material prefixes) from the one engine-core blend table.
 */
import {
  VFX_BURST_MATERIAL_PREFIX,
  VFX_ELEMENT_MATERIAL_PREFIX,
  VFX_RUNTIME_BLEND,
} from '../../vfx/blendRuntime';

const dstCases = Object.entries(VFX_RUNTIME_BLEND).map(
  ([mode, blend]) =>
    `                case "${mode}": dst = UnityEngine.Rendering.BlendMode.${blend.unityDst}; break;`,
);

export const CS_VFX_BLEND_TYPES: readonly string[] = [
  '    [Serializable] public sealed class AshfoxVfxLayer { public string id = ""; public string blendMode = ""; }',
];

export const CS_VFX_BLEND_METHODS: readonly string[] = [
  '        private string _manifestDir = "";',
  '        public void RegisterVfxPrefab(string id, GameObject prefab)',
  '        {',
  '            _vfxPrefabs[id] = prefab;',
  '            var spec = LoadManifestVfxSpec(id);',
  '            if (spec == null) Debug.LogWarning($"Ashfox: no .vfx.json for {id} (LoadManifestFromStreamingAssets first); VFX blend modes not applied");',
  '            else ApplyVfxBlend(prefab, spec);',
  '        }',
  '        public void RegisterVfxPrefab(string id, GameObject prefab, AshfoxVfxSpec spec)',
  '        {',
  '            _vfxPrefabs[id] = prefab;',
  '            ApplyVfxBlend(prefab, spec);',
  '        }',
  '        private AshfoxVfxSpec LoadManifestVfxSpec(string id)',
  '        {',
  '            if (!_assets.TryGetValue(id, out var entry) || string.IsNullOrEmpty(entry.vfxSpec) || string.IsNullOrEmpty(_manifestDir)) return null;',
  '            string full = Path.Combine(_manifestDir, entry.vfxSpec);',
  '            return File.Exists(full) ? LoadVfxSpecFromJson(File.ReadAllText(full)) : null;',
  '        }',
  '        /// <summary>Straight-alpha texels: alpha is applied once by the blend state, never premultiplied again.</summary>',
  '        public static void ApplyVfxBlend(GameObject root, AshfoxVfxSpec spec)',
  '        {',
  '            var table = new Dictionary<string, string>();',
  `            foreach (var el in spec.elements ?? Array.Empty<AshfoxVfxLayer>()) table["${VFX_ELEMENT_MATERIAL_PREFIX}" + el.id] = el.blendMode;`,
  `            foreach (var b in spec.bursts ?? Array.Empty<AshfoxVfxLayer>()) table["${VFX_BURST_MATERIAL_PREFIX}" + b.id] = b.blendMode;`,
  '            foreach (var r in root.GetComponentsInChildren<Renderer>(true))',
  '                foreach (var mat in r.sharedMaterials)',
  '                    if (mat != null && table.TryGetValue(mat.name.Replace(" (Instance)", ""), out var mode)) ApplyVfxBlendMode(mat, mode);',
  '        }',
  '        private static void ApplyVfxBlendMode(Material mat, string mode)',
  '        {',
  '            UnityEngine.Rendering.BlendMode dst;',
  '            switch (mode)',
  '            {',
  ...dstCases,
  '                default: Debug.LogError($"Ashfox: unknown VFX blend mode \\"{mode}\\" on {mat.name}"); return;',
  '            }',
  '            if (!mat.HasProperty("_SrcBlend") || !mat.HasProperty("_DstBlend"))',
  '            {',
  '                Debug.LogWarning($"Ashfox: shader {mat.shader.name} on {mat.name} exposes no _SrcBlend/_DstBlend; VFX blend mode {mode} not applied");',
  '                return;',
  '            }',
  '            mat.SetOverrideTag("RenderType", "Transparent");',
  '            mat.SetInt("_SrcBlend", (int)UnityEngine.Rendering.BlendMode.SrcAlpha);',
  '            mat.SetInt("_DstBlend", (int)dst);',
  '            if (mat.HasProperty("_ZWrite")) mat.SetInt("_ZWrite", 0);',
  '            if (mat.HasProperty("_Surface")) mat.SetFloat("_Surface", 1f);',
  '            mat.renderQueue = (int)UnityEngine.Rendering.RenderQueue.Transparent;',
  '        }',
];
