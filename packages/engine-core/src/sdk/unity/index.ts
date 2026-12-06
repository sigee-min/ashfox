import type { GeneratedSdkFile, SdkGenerationOptions, SdkTargetStrategy } from '../contract';
import { CS_HOT_RELOAD_FIELDS, CS_HOT_RELOAD_METHODS, CS_HOT_RELOAD_TYPES } from '../hotReload';
import { UNITY_ACTOR_BODY_LINES } from './actor';
import { emitUnityHookSchemas } from './hookSchemas';
import { CS_CROWD_METHODS, CS_CROWD_TYPES } from './crowd';
import { CS_CLIP_FIELDS, CS_CLIP_METHODS, CS_CLIP_TYPES } from './clips';
import { CS_INSTANCING_METHODS, CS_INSTANCING_TYPES } from './instancing';
import { CS_SPRITE_METHODS, CS_SPRITE_TYPES } from './sprite';
import { CS_VFX_FIELDS, CS_VFX_METHODS } from './vfx';
import { CS_VFX_BLEND_METHODS, CS_VFX_BLEND_TYPES } from './vfxBlend';
import {
  CS_WORLD_FIELDS,
  CS_WORLD_FOLIAGE_MASK_SHADER,
  CS_WORLD_LEAF_BLOCK_SHADER,
  CS_WORLD_METHODS,
  CS_WORLD_TYPES,
} from './world';
import { CS_WORLD_SKY_SHADER } from './worldAtmo';
import { CS_WORLD_WATER_SHADER } from './worldWater';

const UNITY_RUNTIME_TYPES: readonly string[] = [
  '    [Serializable] public sealed class AshfoxSoundPlayback { public string kind = "oneshot"; public int startFrame; public int endFrame; }',
  '    [Serializable] public sealed class AshfoxSoundVariant { public string id = ""; public string file = ""; public float durationSeconds; public int sampleRate = 48000; public int channels = 2; public bool stream; public string codec = ""; public AshfoxSoundPlayback playback = new AshfoxSoundPlayback(); }',
  '    [Serializable] public sealed class AshfoxColliderEntry { public string shape = "box"; public string axis = "y"; public float[] center = Array.Empty<float>(); public float[] size = Array.Empty<float>(); public float radius = 0.25f; public float height = 1.0f; }',
  '    [Serializable] public sealed class AshfoxHitZoneEntry { public string id = ""; public string bone = ""; public string shape = "box"; public float multiplier = 1.0f; public string tag = ""; public float[] center = Array.Empty<float>(); public float[] localCenter = Array.Empty<float>(); public float[] size = Array.Empty<float>(); public float radius = 0.25f; public float height = 1.0f; }',
  '    [Serializable] public sealed class AshfoxDamageStateMeta { public string state = "intact"; public string baseId = ""; public string breakVfx = ""; public string breakSound = ""; }',
  '    [Serializable] public sealed class AshfoxColliderSet { public string profile = "prop"; public AshfoxColliderEntry[] colliders = Array.Empty<AshfoxColliderEntry>(); public AshfoxHitZoneEntry[] hitzones = Array.Empty<AshfoxHitZoneEntry>(); }',
  '    [Serializable] public sealed class AshfoxCrowdClipMeta { public int id; public int startRow; public int frameCount; public float durationSeconds; public string loop = "loop"; }',
  '    [Serializable] public sealed class AshfoxCrowdMeta { public string texture = ""; public string meta = ""; public int boneCount; public int texelsPerBone = 3; public int width; public int height; public int fps = 30; public string format = "rgba16f"; public float[] normalScale = Array.Empty<float>(); }',
  '    [Serializable] public sealed class AshfoxAssetEntry { public string id = ""; public string kind = "model"; public string path = ""; public string meta = ""; public string model = ""; public string vfxSpec = ""; public string loop = ""; public float durationSeconds; public string hooks = ""; public string codec = ""; public AshfoxSoundVariant[] variants = Array.Empty<AshfoxSoundVariant>(); public AshfoxColliderSet colliders; public AshfoxDamageStateMeta damageState; public AshfoxCrowdMeta crowd; public string image = ""; public int width; public int height; public float pixelsPerUnit; public string filter = ""; public AshfoxNineSlice nineSlice; }',
  '    [Serializable] public sealed class AshfoxManifest { public string format = "ashfox-game-assets"; public int version = 1; public AshfoxAssetEntry[] assets = Array.Empty<AshfoxAssetEntry>(); }',
  '    [Serializable] public sealed class AshfoxHookAnchor { public string id = ""; public string schema = ""; public string bone = ""; public float[] position = Array.Empty<float>(); public float[] rotation = Array.Empty<float>(); }',
  '    [Serializable] public sealed class AshfoxHooksDocument { public int schemaVersion = 1; public string assetId = ""; public AshfoxHookAnchor[] anchors = Array.Empty<AshfoxHookAnchor>(); public AshfoxColliderSet colliders; public AshfoxDamageStateMeta damageState; }',
  '    [Serializable] public sealed class AshfoxVfxSpec { public string name = ""; public float durationSeconds = 0.5f; public int fps = 30; public string loop = "once"; public AshfoxVfxLayer[] elements = Array.Empty<AshfoxVfxLayer>(); public AshfoxVfxLayer[] bursts = Array.Empty<AshfoxVfxLayer>(); }',
  ...CS_VFX_BLEND_TYPES,
  ...CS_HOT_RELOAD_TYPES,
  ...CS_CLIP_TYPES,
];

const UNITY_RUNTIME_HEADER: readonly string[] = [
  '    public sealed class AshfoxRuntime : MonoBehaviour',
  '    {',
  '        public const float Lod1Distance = 18f;',
  '        public const float Lod2Distance = 45f;',
  '        public const float AnimCullDistance = 80f;',
  '        private readonly Dictionary<string, AshfoxAssetEntry> _assets = new Dictionary<string, AshfoxAssetEntry>();',
  '        private readonly Dictionary<string, Queue<GameObject>> _vfxPools = new Dictionary<string, Queue<GameObject>>();',
  '        private readonly Dictionary<string, GameObject> _vfxPrefabs = new Dictionary<string, GameObject>();',
  '        private readonly Dictionary<string, AudioClip> _audioClips = new Dictionary<string, AudioClip>();',
  '        private readonly Stack<AudioSource> _sourcePool = new Stack<AudioSource>();',
  '        private readonly Dictionary<(Mesh, Material, int), AshfoxInstancedBatch> _instanced = new Dictionary<(Mesh, Material, int), AshfoxInstancedBatch>();',
  '        private readonly List<AshfoxAssetActor> _actors = new List<AshfoxAssetActor>();',
  '        private int _frameIndex;',
  ...CS_HOT_RELOAD_FIELDS,
  ...CS_WORLD_FIELDS,
  ...CS_CLIP_FIELDS,
  ...CS_VFX_FIELDS,
  '        public AshfoxManifest Manifest { get; private set; }',
  '',
  '        public AshfoxManifest LoadManifestFromJson(string json)',
  '        {',
  '            Manifest = JsonUtility.FromJson<AshfoxManifest>(json);',
  '            _assets.Clear(); _crowdClips.Clear();',
  '            if (Manifest?.assets != null) foreach (var entry in Manifest.assets) { _assets[entry.id] = entry; IndexManifestCrowdClips(json, entry); }',
  '            return Manifest;',
  '        }',
  '        public AshfoxManifest LoadManifestFromStreamingAssets(string relativePath = "assets.json")',
  '        {',
  '            string full = Path.Combine(Application.streamingAssetsPath, relativePath);',
  '            _manifestDir = Path.GetDirectoryName(full) ?? "";',
  '            return LoadManifestFromJson(File.ReadAllText(full));',
  '        }',
  '        public static AshfoxHooksDocument LoadHooksFromJson(string json) => JsonUtility.FromJson<AshfoxHooksDocument>(json);',
  '        public static AshfoxVfxSpec LoadVfxSpecFromJson(string json) => JsonUtility.FromJson<AshfoxVfxSpec>(json);',
  ...CS_VFX_BLEND_METHODS,
  ...CS_VFX_METHODS,
];

const UNITY_RUNTIME_AUDIO: readonly string[] = [
  '        public AshfoxSoundVariant PrimaryVariant(string id) => _assets.TryGetValue(id, out var entry) && entry.variants != null && entry.variants.Length > 0 ? entry.variants[0] : null;',
  '        public bool IsStreamed(string id) => PrimaryVariant(id)?.stream ?? false;',
  '        public bool IsLoop(string id) => PrimaryVariant(id)?.playback?.kind == "loop";',
  '        public AudioClipLoadType PreferredLoadType(string id) => IsStreamed(id) ? AudioClipLoadType.Streaming : AudioClipLoadType.DecompressOnLoad;',
  '        public AudioType PreferredAudioType(string id) => ResolveCodec(id) == "ogg" ? AudioType.OGGVORBIS : AudioType.WAV;',
  '        public string ResolveCodec(string id)',
  '        {',
  '            var variant = PrimaryVariant(id);',
  '            if (variant != null && !string.IsNullOrEmpty(variant.codec)) return variant.codec;',
  '            return _assets.TryGetValue(id, out var entry) && !string.IsNullOrEmpty(entry.codec) ? entry.codec : "wav";',
  '        }',
  '',
  '        public void ConfigureAudioDownload(string id, DownloadHandlerAudioClip handler)',
  '        {',
  '            if (handler != null) handler.streamAudio = IsStreamed(id);',
  '        }',
  '',
  '        public void RegisterAudioClip(string id, AudioClip clip)',
  '        {',
  '            if (clip == null) return;',
  '            _audioClips[id] = clip;',
  '            if (!IsStreamed(id) && clip.loadState == AudioDataLoadState.Unloaded) clip.LoadAudioData();',
  '        }',
  '',
  '        public void PrewarmAudioSources(int count)',
  '        {',
  '            if (_disposed) return;',
  '            for (int i = 0; i < count; i++) ReturnAudioSource(CreateAudioSource());',
  '        }',
  '',
  '        public AudioSource RentAudioSource()',
  '        {',
  '            if (_disposed) return null;',
  '            var source = _sourcePool.Count > 0 ? _sourcePool.Pop() : CreateAudioSource();',
  '            source.gameObject.SetActive(true);',
  '            return source;',
  '        }',
  '',
  '        public void ReturnAudioSource(AudioSource source)',
  '        {',
  '            if (source == null) return;',
  '            source.Stop(); source.clip = null; source.loop = false;',
  '            if (_disposed) { Destroy(source.gameObject); return; }',
  '            source.gameObject.SetActive(false);',
  '            _sourcePool.Push(source);',
  '        }',
  '',
  '        private AudioSource CreateAudioSource()',
  '        {',
  '            var go = new GameObject("ashfox_audio");',
  '            go.transform.SetParent(transform, false);',
  '            var source = go.AddComponent<AudioSource>();',
  '            source.playOnAwake = false; source.spatialBlend = 1.0f;',
  '            return source;',
  '        }',
  '',
  '        public bool TryPlaySound(string id, AudioSource source)',
  '        {',
  '            if (source == null || !_audioClips.TryGetValue(id, out var clip)) return false;',
  '            source.spatialBlend = 1.0f;',
  '            if (IsLoop(id)) { source.clip = clip; source.loop = true; source.Play(); }',
  '            else source.PlayOneShot(clip);',
  '            return true;',
  '        }',
  '',
];

const UNITY_RUNTIME_METHODS: readonly string[] = [
  ...CS_VFX_METHODS,
  ...CS_CLIP_METHODS,
  '        public AshfoxAssetActor Spawn(string assetId, GameObject prefab, Vector3 position, Quaternion rotation, string hooksJson = null)',
  '        {',
  '            var go = Instantiate(prefab, position, rotation);',
  '            var actor = go.GetComponent<AshfoxAssetActor>() ?? go.AddComponent<AshfoxAssetActor>();',
  '            _assets.TryGetValue(assetId, out var entry);',
  '            var hooks = string.IsNullOrEmpty(hooksJson) ? null : LoadHooksFromJson(hooksJson);',
  '            actor.Initialize(this, assetId, hooks, hooks?.colliders ?? entry?.colliders);',
  '            _actors.Add(actor);',
  '            return actor;',
  '        }',
  '',
  '        public void Update(float dt, Camera camera = null) =>',
  '            UpdateAt(dt, camera != null ? (Vector3?)camera.transform.position : null);',
  '',
  '        public void Update(float dt, Vector3 cameraPosition) => UpdateAt(dt, cameraPosition);',
  '',
  '        private void UpdateAt(float dt, Vector3? cameraPosition)',
  '        {',
  '            for (int i = _actors.Count - 1; i >= 0; i--)',
  '            {',
  '                var actor = _actors[i];',
  '                if (actor == null) { _actors.RemoveAt(i); continue; }',
  '                float distSq = cameraPosition.HasValue ? (actor.transform.position - cameraPosition.Value).sqrMagnitude : 0f;',
  '                actor.TickAnimation(dt, distSq, _frameIndex);',
  '            }',
  '            _frameIndex++;',
  '            TickVfx(dt);',
  '            foreach (var c in _crowds) { c.Update(dt); c.Render(); }',
  '        }',
  '',
  ...CS_HOT_RELOAD_METHODS,
  ...CS_SPRITE_METHODS,
  ...CS_INSTANCING_METHODS,
  ...CS_CROWD_METHODS,
  ...CS_WORLD_METHODS,
  '    }',
];

const wrapCsNamespace = (
  ns: string,
  usings: readonly string[],
  bodyLines: readonly string[],
): string =>
  [
    '// Generated by Ashfox Runtime SDK (C#) — do not edit.',
    ...usings,
    '',
    `namespace ${ns}`,
    '{',
    ...bodyLines,
    '}',
    '',
  ].join('\n');

const unityFile = (fileName: string, content: string): GeneratedSdkFile =>
  Object.freeze({ target: 'unity', fileName, content });

const UNITY_SHADER_FILES: readonly (readonly [string, string])[] = [
  ['AshfoxWorldWater.shader', CS_WORLD_WATER_SHADER],
  ['AshfoxWorldSky.shader', CS_WORLD_SKY_SHADER],
  ['AshfoxWorldFoliageMask.shader', CS_WORLD_FOLIAGE_MASK_SHADER],
  ['AshfoxWorldLeafBlock.shader', CS_WORLD_LEAF_BLOCK_SHADER],
];

const emitUnitySdk = (options?: SdkGenerationOptions): readonly GeneratedSdkFile[] => {
  const ns = options?.namespace ?? 'Ashfox.Runtime';
  const manifestNote = options?.manifest
    ? `// Manifest assets (${options.manifest.assets.length}): ${options.manifest.assets.map((a) => a.id).join(', ')}\n`
    : '';
  const hookSchemaLines = emitUnityHookSchemas(options?.hookSchemas ?? [], {
    namespace: options?.hookNamespace ?? 'Ashfox.Hooks',
    ...(options?.classPrefix ? { classPrefix: options.classPrefix } : {}),
  });
  const runtimeContent =
    manifestNote +
    wrapCsNamespace(
      ns,
      [
        'using System;',
        'using System.Collections.Generic;',
        'using System.Globalization;',
        'using System.IO;',
        'using System.Text;',
        'using UnityEngine;',
        'using UnityEngine.Networking;',
      ],
      [
        ...UNITY_RUNTIME_TYPES,
        ...CS_INSTANCING_TYPES,
        ...CS_SPRITE_TYPES,
        ...CS_CROWD_TYPES,
        ...CS_WORLD_TYPES,
        ...UNITY_RUNTIME_HEADER,
        ...UNITY_RUNTIME_AUDIO,
        ...UNITY_RUNTIME_METHODS,
      ],
    ) +
    (hookSchemaLines.length > 0 ? `${hookSchemaLines.join('\n')}\n` : '');
  return Object.freeze([
    unityFile('AshfoxRuntime.cs', runtimeContent),
    unityFile(
      'AshfoxAssetActor.cs',
      wrapCsNamespace(
        ns,
        [
          'using System;',
          'using System.Collections.Generic;',
          'using UnityEngine;',
          'using UnityEngine.Events;',
        ],
        [...UNITY_ACTOR_BODY_LINES],
      ),
    ),
    ...UNITY_SHADER_FILES.map(([name, src]) => unityFile(name, src)),
  ]);
};

export const UNITY_SDK_STRATEGY: SdkTargetStrategy = Object.freeze({
  target: 'unity',
  files: emitUnitySdk,
});
