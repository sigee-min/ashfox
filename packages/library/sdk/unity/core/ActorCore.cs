// Layer 2 Unity core: BAT crowd buffer logic and AshfoxAssetActor (actor/socket/armor/IK/hitzone/damage state).
// @ashfox:crowd-core-start
    public sealed class AshfoxCrowdClip
    {
        public string Name; public int Id; public int StartRow; public int FrameCount; public float DurationSeconds; public bool Loop;
        public AshfoxCrowdClip(string name, int id, int startRow, int frameCount, float durationSeconds, bool loop)
        { Name = name; Id = id; StartRow = startRow; FrameCount = frameCount; DurationSeconds = durationSeconds; Loop = loop; }
    }

    public sealed class AshfoxCrowdBatch : IDisposable
    {
        public const int MaxBatch = 1023;
        public const string CrowdSkinShaderSource = AshfoxSdkShaders.CrowdSkin;

        private readonly Mesh _mesh; private readonly bool _ownsMesh; private readonly Material _material; private readonly int _subMesh;
        private readonly Texture2D _batTexture; private readonly bool _ownsTexture;
        private readonly Dictionary<string, AshfoxCrowdClip> _clips = new Dictionary<string, AshfoxCrowdClip>();
        private readonly List<Matrix4x4> _matrices = new List<Matrix4x4>();
        private readonly List<Vector4> _clipVecs = new List<Vector4>();
        private readonly List<Vector4> _stateVecs = new List<Vector4>();
        private readonly List<int> _ids = new List<int>();
        private readonly Dictionary<int, int> _slots = new Dictionary<int, int>();
        private readonly Matrix4x4[] _matBuf = new Matrix4x4[MaxBatch];
        private readonly Vector4[] _clipBuf = new Vector4[MaxBatch];
        private readonly Vector4[] _stateBuf = new Vector4[MaxBatch];
        private readonly AshfoxCrowdDrawAdapter _drawAdapter = new AshfoxCrowdDrawAdapter();
        private readonly Action _onDispose; private AshfoxCrowdClip _defaultClip; private Vector4 _normScale = new Vector4(1f, 1f, 1f, 0f); private float _time; private int _nextId; private bool _disposed;

        public AshfoxCrowdBatch(Texture2D batTexture, bool ownsTexture, Mesh mesh, Material material, int subMesh, IReadOnlyDictionary<string, AshfoxCrowdClip> clips, int capacity, AshfoxWorldHandle world, Action onDispose = null, Vector3? normalScale = null)
        {
            World = world ?? throw new ArgumentNullException(nameof(world));
            _batTexture = batTexture; _ownsTexture = ownsTexture; _material = material; _subMesh = subMesh; _onDispose = onDispose;
            if (mesh != null)
            {
                _mesh = UnityEngine.Object.Instantiate(mesh); _ownsMesh = true;
                var b = _mesh.bounds; b.Expand(Mathf.Max(16f, b.size.magnitude * 4f)); _mesh.bounds = b;
            }
            Capacity = Mathf.Max(0, capacity);
            if (normalScale.HasValue) _normScale = new Vector4(normalScale.Value.x, normalScale.Value.y, normalScale.Value.z, 0f);
            if (_material != null && !_material.enableInstancing) _material.enableInstancing = true;
            if (clips != null) foreach (var kv in clips) { _clips[kv.Key] = kv.Value; if (_defaultClip == null) _defaultClip = kv.Value; }
        }

        public AshfoxWorldHandle World { get; }
        public int Capacity { get; }
        public int Count => _matrices.Count;
        public int DrawCallCount => (_matrices.Count + MaxBatch - 1) / MaxBatch;
        public void DefineClip(AshfoxCrowdClip clip) { if (clip != null) { _clips[clip.Name] = clip; if (_defaultClip == null) _defaultClip = clip; } }

        public int Add(Matrix4x4 matrix, string clipName = null)
        {
            if (_disposed || _matrices.Count >= Capacity) return -1;
            int id = _nextId++; var clip = !string.IsNullOrEmpty(clipName) && _clips.TryGetValue(clipName, out var found) ? found : _defaultClip;
            _slots[id] = _matrices.Count; _ids.Add(id); _matrices.Add(matrix);
            _clipVecs.Add(clip != null ? new Vector4(clip.StartRow, clip.FrameCount, clip.DurationSeconds, clip.Loop ? 1f : 0f) : Vector4.zero);
            _stateVecs.Add(new Vector4(_time, 1f, 1f, 0f));
            return id;
        }

        public bool SetTransform(int id, Matrix4x4 matrix)
        {
            if (!_slots.TryGetValue(id, out var slot)) return false;
            _matrices[slot] = matrix; return true;
        }

        public bool SetWetExposure(int id, float exposure)
        {
            if (!_slots.TryGetValue(id, out var slot)) return false;
            var s = _stateVecs[slot];
            s.z = Mathf.Clamp01(exposure);
            _stateVecs[slot] = s;
            return true;
        }

        public void SyncWetExposure()
        {
            if (_disposed || World.IsDisposed) return;
            for (int i = 0; i < _matrices.Count; i++)
            {
                var c = _matrices[i].GetColumn(3);
                var s = _stateVecs[i];
                s.z = AshfoxWetBinding.EntityExposure(c.x,c.y,c.z,(x,y,z) => World.QueryWetExposureAt(new Vector3(x,y,z)));
                _stateVecs[i] = s;
            }
        }

        public bool Play(int id, string clipName, bool? loop = null, float phase = 0f, float speed = 1f)
        {
            if (!_slots.TryGetValue(id, out var slot) || !_clips.TryGetValue(clipName, out var clip)) return false;
            _clipVecs[slot] = new Vector4(clip.StartRow, clip.FrameCount, clip.DurationSeconds, (loop ?? clip.Loop) ? 1f : 0f);
            float exp = _stateVecs[slot].z;
            _stateVecs[slot] = new Vector4(_time - phase, speed, exp, 0f); return true;
        }

        public bool Remove(int id)
        {
            if (!_slots.TryGetValue(id, out var slot)) return false;
            int last = _matrices.Count - 1;
            _matrices[slot] = _matrices[last]; _clipVecs[slot] = _clipVecs[last]; _stateVecs[slot] = _stateVecs[last];
            _ids[slot] = _ids[last]; _slots[_ids[slot]] = slot;
            _matrices.RemoveAt(last); _clipVecs.RemoveAt(last); _stateVecs.RemoveAt(last); _ids.RemoveAt(last); _slots.Remove(id);
            return true;
        }

        public void SetBounds(Bounds localBounds) { if (_mesh != null) _mesh.bounds = localBounds; }
        public void Update(float dt) { if (!_disposed && dt > 0f) _time += dt; }

        public void Render()
        {
            if (_disposed || World.IsDisposed || _mesh == null || _material == null || _batTexture == null) return;
            for (int start = 0; start < _matrices.Count; start += MaxBatch)
            {
                int n = Mathf.Min(MaxBatch, _matrices.Count - start);
                _matrices.CopyTo(start, _matBuf, 0, n); _clipVecs.CopyTo(start, _clipBuf, 0, n); _stateVecs.CopyTo(start, _stateBuf, 0, n);
                _drawAdapter.DrawCrowdBatch(_mesh, _subMesh, _material, _batTexture, _time, _normScale, _matBuf, _clipBuf, _stateBuf, n, World.GetWetness());
            }
        }

        public void Dispose()
        {
            if (_disposed) return; _disposed = true;
            _matrices.Clear(); _clipVecs.Clear(); _stateVecs.Clear(); _ids.Clear(); _slots.Clear();
            if (_ownsMesh && _mesh != null) UnityEngine.Object.Destroy(_mesh);
            if (_ownsTexture && _batTexture != null) UnityEngine.Object.Destroy(_batTexture);
            _onDispose?.Invoke();
        }
    }
// @ashfox:crowd-core-end

// @ashfox:actor-start
// Generated by Ashfox Runtime SDK (C#) — do not edit.
using System;
using System.Collections.Generic;
using System.Text.RegularExpressions;
using UnityEngine;
using UnityEngine.Events;

namespace Ashfox.Runtime
{
    [Serializable] public sealed class AshfoxCuePayload { public string kind = "event"; public string name = ""; public string anchor = ""; public string dataJson = "{}"; public Vector3 worldPosition; }
    [Serializable] public sealed class AshfoxCueUnityEvent : UnityEvent<AshfoxCuePayload> {}

    [RequireComponent(typeof(Animator))]
    public sealed class AshfoxAssetActor : MonoBehaviour
    {
        private static readonly Regex DeathClipRegex = new Regex(@"(?:^|[_-])(?:death|die|dying|collapse|fall_dead|topple|slump)(?:$|[_-])", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private readonly Dictionary<string, Transform> _anchors = new Dictionary<string, Transform>();
        private readonly Dictionary<string, Transform> _bones = new Dictionary<string, Transform>();
        private readonly List<Transform> _damageNodes = new List<Transform>();
        private readonly List<Renderer> _renderers = new List<Renderer>();
        private readonly Dictionary<Collider, AshfoxHitZoneEntry> _hitZones = new Dictionary<Collider, AshfoxHitZoneEntry>();
        private readonly Dictionary<string, AshfoxAssetActor> _equipped = new Dictionary<string, AshfoxAssetActor>();
        private readonly Dictionary<string, GameObject> _damagePrefabs = new Dictionary<string, GameObject>();
        private readonly Dictionary<string, AudioSource> _loopSources = new Dictionary<string, AudioSource>();
        private readonly List<(float time, string name, string anchor)> _timedCues = new List<(float, string, string)>();
        private readonly List<GameObject> _ownedLoopVfx = new List<GameObject>();
        private readonly HashSet<string> _reportedMissing = new HashSet<string>();
        private AshfoxRuntime _runtime; private Animator _animator; private LODGroup _lodGroup; private AudioSource _oneShotSource; private GameObject _damageInstance;
        private AnimationClip _activeClip; private AshfoxClipMeta _clipMeta; private string _activeStateName = ""; private float _clipTime; private bool _clipFirstTick = true;
        private float _deathHoldSeconds = -1f; private float _deathFadeSeconds = 1f; private float _deathSinkMeters = 0.6f; private bool _deathAutoDispose = true; private float _deathTimer; private float _deathBaseY;
        public float CueClock { get; private set; }
        public string AssetId { get; private set; }
        public string DamageState { get; private set; } = "intact";
        public string LifecycleState { get; private set; } = "alive";
        public bool IsDead => LifecycleState != "alive";
        public AshfoxHooksDocument Hooks { get; private set; }
        public AshfoxRigMeta Rig { get; private set; }
        public AshfoxArmorMeta Armor { get; private set; }
        public AshfoxCueUnityEvent onCueTriggered = new AshfoxCueUnityEvent();
        public event Action<AshfoxCuePayload> OnCue;

        public void Initialize(AshfoxRuntime runtime, string assetId, AshfoxHooksDocument hooks, AshfoxColliderSet colliders)
        {
            _runtime = runtime; AssetId = assetId; Hooks = hooks;
            var entry = runtime != null ? runtime.GetAssetEntry(assetId) : null;
            Rig = (hooks?.rig != null && !string.IsNullOrEmpty(hooks.rig.contract)) ? hooks.rig : entry?.rig;
            Armor = hooks?.armor ?? entry?.armor;
            if (hooks?.damageState != null && !string.IsNullOrEmpty(hooks.damageState.state)) DamageState = hooks.damageState.state;
            _animator = GetComponent<Animator>(); _lodGroup = GetComponent<LODGroup>();
            IndexHierarchy(); ValidateAnchors(hooks); AttachColliders(colliders);
        }

        public Transform GetAnchor(string anchorId)
        {
            if (string.IsNullOrEmpty(anchorId)) return transform;
            if (_anchors.TryGetValue(anchorId, out var tr)) return tr;
            ReportMissingNode("anchor_" + anchorId);
            return transform;
        }

        public AshfoxHitZoneEntry GetHitZone(Collider collider) => LifecycleState == "alive" && collider != null && _hitZones.TryGetValue(collider, out var hz) ? hz : null;
        public void RegisterDamageStatePrefab(string state, GameObject prefab) => _damagePrefabs[state] = prefab;
        public void ScheduleCue(float time, string name, string anchor = "") => _timedCues.Add((time, name, anchor));
        public float WetExposure { get; private set; } = 1f;
        private readonly List<Material> _ownedWetMats = new List<Material>();
        private readonly Dictionary<Material, Material> _wetMatMap = new Dictionary<Material, Material>();

        public AshfoxWorldHandle World { get; private set; }

        internal void BindOwningWorld(AshfoxWorldHandle world)
        {
            if (World != null && World != world) throw new InvalidOperationException("Actor already has an owning world");
            World = world;
            SyncWetExposure();
        }

        public float SyncWetExposure()
        {
            if (LifecycleState == "disposed" || World == null || World.IsDisposed) return WetExposure;
            var pos = transform.position;
            WetExposure = AshfoxWetBinding.EntityExposure(pos.x,pos.y,pos.z,(x,y,z) => World.QueryWetExposureAt(new Vector3(x,y,z)));
            ApplyWetExposureToRenderers(WetExposure);
            foreach (var eq in _equipped.Values) if (eq != null) eq.SyncWetExposure();
            return WetExposure;
        }

        private static bool CopyActorTexture(Material source, Material target, string from, string to, bool gltf = false)
        {
            if (!source.HasProperty(from)) return false;
            var texture = source.GetTexture(from);
            target.SetTexture(to, texture);
            target.SetTextureScale(to, source.GetTextureScale(from));
            target.SetTextureOffset(to, source.GetTextureOffset(from));
            if (gltf)
            {
                var rotation = source.HasProperty(from + "_Rotation") ? source.GetVector(from + "_Rotation") : Vector4.zero;
                var uvSet = source.HasProperty(from + "_texCoord") ? source.GetFloat(from + "_texCoord") : 0f;
                target.SetVector(to + "_ActorUv", new Vector4(rotation.x, rotation.y, uvSet, 0f));
            }
            return texture != null;
        }

        private static void CopyGltfActorPbr(Material source, Material target)
        {
            CopyActorTexture(source, target, "baseColorTexture", "_MainTex", true);
            CopyActorTexture(source, target, "emissiveTexture", "_EmissionMap", true);
            CopyActorTexture(source, target, "occlusionTexture", "_OcclusionMap", true);
            bool hasNormal = CopyActorTexture(source, target, "normalTexture", "_BumpMap", true);
            bool hasMetallic = CopyActorTexture(source, target, "metallicRoughnessTexture", "_MetallicGlossMap", true);
            target.SetFloat("_ActorHasNormalMap", hasNormal ? 1f : 0f);
            target.SetFloat("_ActorHasMetallicMap", hasMetallic ? 1f : 0f);
            target.SetFloat("_ActorGltfPbr", 1f);
            target.SetColor("_Color", source.GetColor("baseColorFactor"));
            target.SetFloat("_Metallic", AshfoxCrowdDrawAdapter.ResolveMetallicFactor(source, "metallicFactor"));
            target.SetFloat("_ActorRoughness", source.GetFloat("roughnessFactor"));
            if (source.HasProperty("normalTexture_scale")) target.SetFloat("_BumpScale", source.GetFloat("normalTexture_scale"));
            if (source.HasProperty("occlusionTexture_strength")) target.SetFloat("_OcclusionStrength", source.GetFloat("occlusionTexture_strength"));
            if (source.HasProperty("emissiveFactor")) target.SetColor("_EmissionColor", source.GetColor("emissiveFactor"));
            if (source.HasProperty("alphaCutoff")) target.SetFloat("_Cutoff", source.GetFloat("alphaCutoff"));
        }

        private static void CopyUnityActorPbr(Material source, Material target)
        {
            CopyActorTexture(source, target, source.HasProperty("_BaseMap") ? "_BaseMap" : "_MainTex", "_MainTex");
            CopyActorTexture(source, target, "_EmissionMap", "_EmissionMap");
            CopyActorTexture(source, target, "_OcclusionMap", "_OcclusionMap");
            bool hasNormal = CopyActorTexture(source, target, "_BumpMap", "_BumpMap");
            bool hasMetallic = CopyActorTexture(source, target, "_MetallicGlossMap", "_MetallicGlossMap");
            target.SetFloat("_ActorHasNormalMap", hasNormal ? 1f : 0f);
            target.SetFloat("_ActorHasMetallicMap", hasMetallic ? 1f : 0f);
            if (source.HasProperty("_BaseColor")) target.SetColor("_Color", source.GetColor("_BaseColor"));
            if (source.HasProperty("_Metallic")) target.SetFloat("_Metallic", AshfoxCrowdDrawAdapter.ResolveMetallicFactor(source, "_Metallic"));
            if (source.HasProperty("_Smoothness")) target.SetFloat("_Glossiness", source.GetFloat("_Smoothness"));
            if (source.HasProperty("_SmoothnessTextureChannel")) target.SetFloat("_ActorSmoothnessAlbedo", source.GetFloat("_SmoothnessTextureChannel"));
        }

        private static bool IsBuiltInRenderPipeline() => UnityEngine.Rendering.GraphicsSettings.currentRenderPipeline == null;

        private Material BuildActorWetMaterial(Material source, float exposure)
        {
            if (!IsBuiltInRenderPipeline()) return source;

            if (!_wetMatMap.TryGetValue(source, out var owned) || owned == null)
            {
                owned = CreateActorWetMaterial(source);
                _wetMatMap[source] = owned;
                _wetMatMap[owned] = owned;
                _ownedWetMats.Add(owned);
            }
            owned.SetFloat("_AshfoxEntitySkyExposure", exposure);
            owned.SetFloat("_AshfoxEntitySurfaceWetness", World.GetWetness().surfaceWetness);
            return owned;
        }

        private static Material CreateActorWetMaterial(Material source)
        {
            if (source.HasProperty("_AshfoxEntitySkyExposure") && source.HasProperty("_AshfoxEntitySurfaceWetness"))
                return new Material(source) { name = source.name + "_actor_wet" };
            var shader = Shader.Find("Ashfox/WorldLeafBlock");
            if (shader == null) throw new InvalidOperationException("Missing Ashfox actor wetness shader");
            var owned = new Material(shader) { name = source.name + "_actor_wet", enableInstancing = true };
            owned.CopyPropertiesFromMaterial(source);
            bool gltf = source.HasProperty("metallicFactor") && source.HasProperty("roughnessFactor");
            if (gltf) CopyGltfActorPbr(source, owned);
            else CopyUnityActorPbr(source, owned);
            owned.SetFloat("_ActorMaterial", 1f);
            owned.SetFloat("_ActorVertexColor", !gltf && source.HasProperty("_VertexColor") ? source.GetFloat("_VertexColor") : 1f);
            bool cutout = source.IsKeywordEnabled("_ALPHATEST_ON") || source.GetTag("RenderType", false) == "TransparentCutout";
            bool transparent = source.GetTag("RenderType", false) == "Transparent" || (source.HasProperty("_Surface") && source.GetFloat("_Surface") > 0.5f);
            float alphaClip = source.HasProperty("_AlphaClip") ? source.GetFloat("_AlphaClip") : (cutout ? 1f : 0f);
            owned.SetFloat("_AlphaClip", gltf && cutout ? 1f : alphaClip);
            owned.SetFloat("_IsOpaque", 1f);
            string cull = gltf && source.HasProperty("_CullMode") ? "_CullMode" : "_Cull";
            owned.SetFloat("_Cull", source.HasProperty(cull) ? source.GetFloat(cull) : 2f);
            float srcBlend = source.HasProperty("_SrcBlend") ? source.GetFloat("_SrcBlend") : (transparent ? 5f : 1f);
            owned.SetFloat("_SrcBlend", srcBlend);
            float dstBlend = source.HasProperty("_DstBlend") ? source.GetFloat("_DstBlend") : (transparent ? 10f : 0f);
            owned.SetFloat("_DstBlend", dstBlend);
            owned.SetFloat("_ZWrite", source.HasProperty("_ZWrite") ? source.GetFloat("_ZWrite") : (transparent ? 0f : 1f));
            owned.SetFloat("_ActorPremultiply", transparent && (source.IsKeywordEnabled("_ALPHAPREMULTIPLY_ON") || (srcBlend == 1f && dstBlend == 10f)) ? 1f : 0f);
            owned.renderQueue = source.renderQueue;
            owned.SetOverrideTag("RenderType", source.GetTag("RenderType", false));
            return owned;
        }

        private void ApplyWetExposureToRenderers(float exposure)
        {
            if (_renderers.Count == 0 && _bones.Count == 0) IndexHierarchy();
            for (int ri = 0; ri < _renderers.Count; ri++)
            {
                var r = _renderers[ri];
                if (r == null) continue;
                var mats = r.sharedMaterials;
                bool changed = false;
                for (int i = 0; i < mats.Length; i++)
                {
                    var m = mats[i];
                    if (m == null) continue;
                    var owned = BuildActorWetMaterial(m, exposure);
                    if (mats[i] != owned) { mats[i] = owned; changed = true; }
                }
                if (changed) r.sharedMaterials = mats;
            }
        }

        public bool TickAnimation(float dt, float distanceSq, int frameIndex)
        {
            if (LifecycleState == "disposed") return false;
            if (LifecycleState == "dead") {
                _deathTimer += dt;
                if (_deathHoldSeconds >= 0f && _deathTimer >= _deathHoldSeconds) { LifecycleState = "despawning"; _deathTimer = 0f; }
                return false;
            }
            if (LifecycleState == "despawning") {
                _deathTimer += dt;
                float u = Mathf.Clamp01(_deathTimer / _deathFadeSeconds);
                var pos = transform.position; pos.y = _deathBaseY - _deathSinkMeters * u; transform.position = pos;
                if (u >= 1f) { gameObject.SetActive(false); if (_deathAutoDispose) Destroy(gameObject); }
                return false;
            }
            TickCues(dt);
            AdvanceClip(dt);
            if (_animator == null) { if (LifecycleState == "dying") EnterDeadState(); return false; }
            if (_animator.enabled) _animator.enabled = false;
            if (LifecycleState == "dying" && (ClipLength() <= 0f || _clipTime >= ClipLength())) { EvaluatePose(); ApplyEquippedOffhandIk(); EnterDeadState(); return true; }
            if (distanceSq >= AshfoxRuntime.AnimCullDistance * AshfoxRuntime.AnimCullDistance) return false;
            int stride = distanceSq >= AshfoxRuntime.Lod2Distance * AshfoxRuntime.Lod2Distance ? 4 : (distanceSq >= AshfoxRuntime.Lod1Distance * AshfoxRuntime.Lod1Distance ? 2 : 1);
            if (stride > 1 && (frameIndex % stride) != 0) return false;
            EvaluatePose(); ApplyEquippedOffhandIk();
            return true;
        }
        private void EnterDeadState() { LifecycleState = "dead"; _deathTimer = 0f; if (_lodGroup != null) _lodGroup.ForceLOD(0); }
        private AnimationClip FindDeathClip(string requested)
        {
            if (!string.IsNullOrEmpty(requested)) { var exact = FindClip(requested); if (exact != null) return exact; }
            if (!string.IsNullOrEmpty(requested) && requested != "death") return null;
            var ctrl = _animator != null ? _animator.runtimeAnimatorController : null;
            if (ctrl == null) return null;
            foreach (var c in ctrl.animationClips) if (c != null && DeathClipRegex.IsMatch(c.name)) return c;
            return null;
        }
        public void Die(string clipName = "death", float holdSeconds = -1f, float fadeSeconds = 1f, float sinkMeters = 0.6f, bool autoDispose = true)
        {
            if (LifecycleState != "alive") return;
            LifecycleState = "dying"; _deathHoldSeconds = holdSeconds; _deathFadeSeconds = Mathf.Max(0.01f, fadeSeconds); _deathSinkMeters = sinkMeters; _deathAutoDispose = autoDispose; _deathTimer = 0f; _deathBaseY = transform.position.y;
            foreach (var col in _hitZones.Keys) if (col != null) col.enabled = false;
            if (_runtime != null) { foreach (var s in _loopSources.Values) _runtime.ReturnAudioSource(s); _loopSources.Clear(); foreach (var v in _ownedLoopVfx) if (v != null) _runtime.StopVfx(v); _ownedLoopVfx.Clear(); }
            var resolved = FindDeathClip(clipName);
            if (resolved != null) { StartClip(resolved.name); if (_lodGroup != null) _lodGroup.ForceLOD(0); return; }
            EnterDeadState();
        }

        private void TickCues(float dt)
        {
            CueClock += dt;
            for (int i = _timedCues.Count - 1; i >= 0; i--)
            {
                var item = _timedCues[i];
                if (CueClock < item.time) continue;
                _timedCues.RemoveAt(i);
                OnCue?.Invoke(new AshfoxCuePayload { name = item.name, anchor = item.anchor, worldPosition = GetAnchor(item.anchor).position });
            }
        }

        private void IndexHierarchy()
        {
            _bones.Clear(); _anchors.Clear(); _damageNodes.Clear(); _renderers.Clear();
            foreach (var tr in GetComponentsInChildren<Transform>(true))
            {
                if (!_bones.ContainsKey(tr.name)) _bones[tr.name] = tr;
                if (tr.name.StartsWith("anchor_", StringComparison.Ordinal)) _anchors[tr.name.Substring(7)] = tr;
                if (IsDamageNode(tr.name)) _damageNodes.Add(tr);
                var r = tr.GetComponent<Renderer>();
                if (r != null) _renderers.Add(r);
            }
        }

        private static bool IsDamageNode(string name) =>
            name.EndsWith("_intact", StringComparison.Ordinal) || name.EndsWith("_damaged", StringComparison.Ordinal) || name.EndsWith("_destroyed", StringComparison.Ordinal);

        private void ValidateAnchors(AshfoxHooksDocument hooks)
        {
            if (hooks?.anchors == null) return;
            foreach (var decl in hooks.anchors) if (!_anchors.ContainsKey(decl.id)) ReportMissingNode("anchor_" + decl.id);
        }

        private void ReportMissingNode(string nodeName)
        {
            if (_reportedMissing.Add(nodeName)) Debug.LogError("ashfox: " + AssetId + " has no GLB node \"" + nodeName + "\"; anchors and hitzones resolve only from the exported GLB nodes", this);
        }

        private Transform FindBoneTransform(string boneName)
        {
            if (string.IsNullOrEmpty(boneName)) return transform;
            string leaf = boneName.Substring(boneName.LastIndexOf('/') + 1);
            return _bones.TryGetValue(leaf, out var tr) ? tr : transform;
        }

        private void AttachColliders(AshfoxColliderSet set)
        {
            _hitZones.Clear();
            if (set?.colliders != null)
            {
                foreach (var item in set.colliders)
                {
                    var center = AshfoxGltfSpace.ToUnity(item.center);
                    if (item.shape == "capsule") { var cap = gameObject.AddComponent<CapsuleCollider>(); cap.direction = 1; cap.center = center; cap.radius = item.radius; cap.height = item.height; }
                    else { var box = gameObject.AddComponent<BoxCollider>(); box.center = center; box.size = item.size != null && item.size.Length == 3 ? new Vector3(item.size[0], item.size[1], item.size[2]) : Vector3.one; }
                }
            }
            if (set?.hitzones == null) return;
            foreach (var hz in set.hitzones) AttachHitZone(hz);
        }

        private void AttachHitZone(AshfoxHitZoneEntry hz)
        {
            if (!_bones.TryGetValue("hitzone_" + hz.id, out var node)) { ReportMissingNode("hitzone_" + hz.id); return; }
            var go = node.gameObject;
            Collider col;
            if (hz.shape == "sphere") { var sp = go.AddComponent<SphereCollider>(); sp.radius = hz.radius > 0 ? hz.radius : 0.25f; col = sp; }
            else if (hz.shape == "capsule") { var cap = go.AddComponent<CapsuleCollider>(); cap.direction = 1; cap.radius = hz.radius > 0 ? hz.radius : 0.25f; cap.height = hz.height > 0 ? hz.height : 1.0f; col = cap; }
            else { var bx = go.AddComponent<BoxCollider>(); bx.size = hz.size != null && hz.size.Length == 3 ? new Vector3(hz.size[0], hz.size[1], hz.size[2]) : Vector3.one; col = bx; }
            col.isTrigger = true;
            _hitZones[col] = hz;
        }

        public void SetDamageState(string state)
        {
            DamageState = state;
            string suffix = "_" + state;
            foreach (var tr in _damageNodes) if (tr != null) tr.gameObject.SetActive(tr.name.EndsWith(suffix, StringComparison.Ordinal));
            if (_damageInstance != null) { Destroy(_damageInstance); _damageInstance = null; }
            if (_damagePrefabs.TryGetValue(state, out var prefab) && prefab != null)
            {
                _damageInstance = Instantiate(prefab, transform);
                _damageInstance.name = "damage_" + state;
            }
            _lodGroup = GetComponentInChildren<LODGroup>(true);
            if (_lodGroup != null) _lodGroup.ForceLOD(LifecycleState == "dying" || LifecycleState == "dead" ? 0 : -1);
            var ds = Hooks?.damageState;
            if (state != "intact" && ds != null && _runtime != null)
            {
                if (!string.IsNullOrEmpty(ds.breakVfx)) _runtime.SpawnVfx(ds.breakVfx, transform);
                if (!string.IsNullOrEmpty(ds.breakSound)) PlaySound(ds.breakSound);
            }
        }

        private void ValidateArmorBinding(string socket, AshfoxArmorMeta childArmor)
        {
            if (childArmor == null) return;
            if (string.IsNullOrEmpty(childArmor.rig) || string.IsNullOrEmpty(childArmor.slot))
                throw new System.ArgumentException($"Malformed armor metadata on socket {socket}: rig and slot must be nonempty strings.", nameof(socket));
            if (Rig == null || string.IsNullOrEmpty(Rig.contract))
                throw new System.InvalidOperationException($"Cannot equip armor for rig {childArmor.rig} onto socket {socket}: host actor declares no rig contract.");
            if (!string.Equals(Rig.contract, childArmor.rig, StringComparison.Ordinal))
                throw new System.ArgumentException($"Armor rig mismatch on socket {socket}: piece targets {childArmor.rig}, but host rig is {Rig.contract}.", nameof(socket));
            if (!string.Equals(socket, childArmor.slot, StringComparison.Ordinal))
                throw new System.ArgumentException($"Armor slot mismatch: piece is authored for {childArmor.slot}, cannot equip onto {socket}.", nameof(socket));
        }

        public AshfoxAssetActor Equip(string socket, GameObject prefab, string assetId = null, string hooksJson = null)
        {
            if (prefab == null) { if (_equipped.TryGetValue(socket, out var prevNull) && prevNull != null) { Destroy(prevNull.gameObject); _equipped.Remove(socket); } ApplyEquippedOffhandIk(); return null; }
            if (!_anchors.TryGetValue(socket, out var mount)) throw new System.ArgumentException($"Unknown socket {socket}: the rig declares no anchor or socket with that id.", nameof(socket));
            var hooks = string.IsNullOrEmpty(hooksJson) ? null : AshfoxRuntime.LoadHooksFromJson(hooksJson);
            ValidateArmorBinding(socket, hooks?.armor ?? _runtime?.GetAssetEntry(assetId)?.armor);
            if (_equipped.TryGetValue(socket, out var prev) && prev != null) { Destroy(prev.gameObject); _equipped.Remove(socket); }
            var go = Instantiate(prefab, mount, false);
            var child = go.GetComponent<AshfoxAssetActor>() ?? go.AddComponent<AshfoxAssetActor>();
            child.Initialize(_runtime, assetId ?? socket, hooks, hooks?.colliders);
            AlignGripToMount(child, go.transform);
            _equipped[socket] = child;
            if (World != null) child.BindOwningWorld(World);
            ApplyEquippedOffhandIk();
            return child;
        }

        private static void AlignGripToMount(AshfoxAssetActor child, Transform rootTr)
        {
            rootTr.localPosition = Vector3.zero;
            rootTr.localRotation = Quaternion.identity;
            rootTr.localScale = Vector3.one;
            Transform anchorTr = null;
            foreach (var key in AshfoxSdkTuning.EquipAlignmentAnchors)
                if (child._anchors.TryGetValue(key, out var found) && found != null) { anchorTr = found; break; }
            if (anchorTr == null) return;
            var inverse = anchorTr.worldToLocalMatrix * rootTr.localToWorldMatrix;
            Vector3 x = inverse.GetColumn(0), y = inverse.GetColumn(1), z = inverse.GetColumn(2);
            rootTr.localPosition = inverse.GetColumn(3);
            rootTr.localRotation = Quaternion.LookRotation(z, y);
            rootTr.localScale = new Vector3(inverse.determinant < 0f ? -x.magnitude : x.magnitude, y.magnitude, z.magnitude);
        }

        private void ApplyEquippedOffhandIk()
        {
            foreach (var chain in AshfoxSdkTuning.OffhandIkChains)
                TrySolveOffhandChain(chain.WeaponSocket, chain.FreeSocket, chain.UpperBone, chain.LowerBone, chain.HandBone, chain.Pole);
        }

        private void TrySolveOffhandChain(string primarySock, string oppositeSock, string upperId, string lowerId, string handId, Vector3 localPole)
        {
            if (_equipped.ContainsKey(oppositeSock)) return;
            if (!_equipped.TryGetValue(primarySock, out var weapon) || weapon == null) return;
            if (!weapon._anchors.TryGetValue(AshfoxSdkTuning.OffhandIkGrip, out var targetTr) || targetTr == null) return;
            if (!_bones.TryGetValue(upperId, out var upper) || !_bones.TryGetValue(lowerId, out var lower)) return;
            var eff = _anchors.TryGetValue(oppositeSock, out var sockTr) ? sockTr : (_bones.TryGetValue(handId, out var hTr) ? hTr : null);
            if (eff == null) return;
            SolveTwoBoneArmIk(upper, lower, eff, targetTr.position, transform.TransformDirection(localPole).normalized);
        }

        public static void SolveTwoBoneArmIk(Transform upper, Transform lower, Transform effector, Vector3 targetPos, Vector3 poleDir)
        {
            Vector3 s = upper.position, e = lower.position, h = effector.position;
            float uLen = Vector3.Distance(e, s), lLen = Vector3.Distance(h, e);
            if (uLen < 1e-4f || lLen < 1e-4f) return;
            float minR = Mathf.Abs(uLen - lLen) + 1e-4f, maxR = (uLen + lLen) * 0.999f;
            float dist = Vector3.Distance(targetPos, s);
            float reach = Mathf.Clamp(dist, minR, Mathf.Max(minR, maxR));
            Vector3 aim = dist > 1e-6f ? (targetPos - s) / dist : (e - s).normalized;
            float cosA = Mathf.Clamp((uLen * uLen + reach * reach - lLen * lLen) / (2f * uLen * reach), -1f, 1f);
            float sinA = Mathf.Sqrt(Mathf.Max(0f, 1f - cosA * cosA));
            Vector3 pole = poleDir - Vector3.Dot(poleDir, aim) * aim;
            if (pole.sqrMagnitude < 1e-6f) pole = Vector3.Cross(aim, Mathf.Abs(aim.z) < 0.9f ? Vector3.forward : Vector3.right);
            pole.Normalize();
            Vector3 mid = s + aim * (uLen * cosA) + pole * (uLen * sinA);
            Vector3 end = s + aim * reach;
            upper.rotation = Quaternion.FromToRotation((e - s).normalized, (mid - s).normalized) * upper.rotation;
            Vector3 e2 = lower.position, h2 = effector.position;
            lower.rotation = Quaternion.FromToRotation((h2 - e2).normalized, (end - e2).normalized) * lower.rotation;
        }

        public void Play(string clipName)
        {
            if (LifecycleState != "alive") return;
            StartClip(clipName);
        }
        private void StartClip(string clipName)
        {
            _activeClip = FindClip(clipName); _activeStateName = clipName ?? ""; _clipTime = 0f; _clipFirstTick = true;
            _clipMeta = _runtime != null ? _runtime.FindClipMeta(AssetId, clipName) : null;
            if (_clipMeta == null) Debug.LogError("ashfox: no clip metadata for " + AssetId + "/" + clipName + "; call AshfoxRuntime.RegisterModelGlb(assetId, glbBytes) so authored cues and loop mode apply", this);
        }

        private AnimationClip FindClip(string clipName)
        {
            var ctrl = _animator != null ? _animator.runtimeAnimatorController : null;
            if (ctrl == null) return null;
            foreach (var c in ctrl.animationClips) if (c != null && c.name == clipName) return c;
            return null;
        }

        private float ClipLength() => _clipMeta != null ? _clipMeta.durationSeconds : (_activeClip != null ? _activeClip.length : 0f);
        private bool ClipLoops() => LifecycleState != "dying" && (_clipMeta != null ? _clipMeta.loop : _activeClip != null && _activeClip.isLooping);

        private void EvaluatePose()
        {
            if (string.IsNullOrEmpty(_activeStateName)) return;
            float len = ClipLength();
            _animator.Play(_activeStateName, 0, len > 0f ? Mathf.Clamp01(_clipTime / len) : 0f);
            _animator.Update(0f);
        }

        private void AdvanceClip(float dt)
        {
            if (string.IsNullOrEmpty(_activeStateName)) return;
            float len = ClipLength();
            float scaled = dt * (_animator != null ? Mathf.Max(0f, _animator.speed) : 1f);
            if (len <= 0f || scaled <= 0f) return;
            float prev = _clipTime; float next = prev + scaled;
            if (ClipLoops())
            {
                while (next >= len) { FireCueWindow(prev, len, _clipFirstTick); prev = 0f; next -= len; _clipFirstTick = true; }
                FireCueWindow(prev, next, _clipFirstTick);
                _clipTime = next;
            }
            else
            {
                float clamped = Mathf.Min(next, len);
                if (clamped >= prev) FireCueWindow(prev, clamped, _clipFirstTick);
                _clipTime = clamped;
            }
            _clipFirstTick = false;
        }

        private void FireCueWindow(float from, float to, bool inclusive)
        {
            if (_clipMeta == null) return;
            foreach (var cue in _clipMeta.cues)
            {
                bool inRange = inclusive ? (cue.time >= from && cue.time <= to) : (cue.time > from && cue.time <= to);
                if (inRange) DispatchCue(cue);
            }
        }

        private void DispatchCue(AshfoxClipCue cue)
        {
            if (cue.kind == "vfx")
            {
                var vfx = _runtime != null ? _runtime.SpawnVfx(cue.name, GetAnchor(cue.anchor)) : null;
                if (vfx != null && _runtime.IsVfxLoop(cue.name)) _ownedLoopVfx.Add(vfx);
                return;
            }
            if (cue.kind == "sound") { PlaySound(cue.name); return; }
            var payload = new AshfoxCuePayload { kind = cue.kind, name = cue.name, anchor = cue.anchor, dataJson = cue.payloadJson, worldPosition = GetAnchor(cue.anchor).position };
            OnCue?.Invoke(payload); onCueTriggered.Invoke(payload);
        }

        public bool PlaySound(string soundId)
        {
            if (_runtime == null || string.IsNullOrEmpty(soundId)) return false;
            if (!_runtime.IsLoop(soundId))
            {
                if (_oneShotSource == null) _oneShotSource = _runtime.RentAudioSource();
                SyncSource(_oneShotSource);
                return _runtime.TryPlaySound(soundId, _oneShotSource);
            }
            if (_loopSources.TryGetValue(soundId, out var active) && active != null) return true;
            var loop = _runtime.RentAudioSource();
            SyncSource(loop);
            if (!_runtime.TryPlaySound(soundId, loop)) { _runtime.ReturnAudioSource(loop); return false; }
            _loopSources[soundId] = loop;
            return true;
        }

        public void StopSound(string soundId)
        {
            if (!_loopSources.TryGetValue(soundId, out var source)) return;
            _loopSources.Remove(soundId);
            if (_runtime != null) _runtime.ReturnAudioSource(source);
        }

        private void SyncSource(AudioSource source) { if (source != null) source.transform.position = transform.position; }

        private void LateUpdate()
        {
            if (_oneShotSource != null) SyncSource(_oneShotSource);
            foreach (var source in _loopSources.Values) SyncSource(source);
        }

        private void OnDestroy()
        {
            LifecycleState = "disposed";
            for (int i = 0; i < _ownedWetMats.Count; i++) if (_ownedWetMats[i] != null) Destroy(_ownedWetMats[i]);
            _ownedWetMats.Clear();
            _wetMatMap.Clear();
            if (_runtime == null) return;
            _runtime.ReturnAudioSource(_oneShotSource); _oneShotSource = null;
            foreach (var source in _loopSources.Values) _runtime.ReturnAudioSource(source);
            _loopSources.Clear();
            foreach (var vfx in _ownedLoopVfx) if (vfx != null) _runtime.StopVfx(vfx);
            _ownedLoopVfx.Clear();
        }
    }
}
// @ashfox:actor-end
