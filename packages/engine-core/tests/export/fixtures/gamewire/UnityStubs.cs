// Minimal compile declarations for compiling the generated Unity SDK under .NET.
// Contains zero Unity runtime simulation; only pure value math and JSON deserialization execute.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;
using UnityEngine.Rendering;
using UnityEngine.Rendering.RenderGraphModule;

namespace UnityEngine
{
    public class Object
    {
        public static readonly List<Object> Destroyed = new();
        public string name; public HideFlags hideFlags;
        public static void Destroy(Object value) { if (value != null) Destroyed.Add(value); }
        public static T Instantiate<T>(T source) where T : Object => source is Mesh m ? (T)(Object)new Mesh { bounds = m.bounds } : default;
        public static T Instantiate<T>(T source, Vector3 pos, Quaternion rot) where T : Object => default;
        public static T Instantiate<T>(T source, Transform parent) where T : Object => default;
        public static T Instantiate<T>(T source, Transform parent, bool worldPositionStays) where T : Object => default;
        public int GetInstanceID() => System.Runtime.CompilerServices.RuntimeHelpers.GetHashCode(this);
    }
    public enum HideFlags { HideAndDontSave }
    public sealed class RequireComponent : Attribute { public RequireComponent(Type t) {} }
    public class Component : Object
    {
        public GameObject gameObject;
        private Transform _transform;
        public Transform transform => _transform ??= new Transform();
        public T GetComponent<T>() where T : Component => default;
        public Component GetComponent(Type type) => default;
        public T GetComponentInParent<T>(bool includeInactive = false) where T : Component => default;
        public T GetComponentInChildren<T>(bool inactive = false) where T : Component => default;
        public T[] GetComponentsInChildren<T>(bool inactive = false) where T : Component => Array.Empty<T>();
        public T[] GetComponents<T>() where T : Component => Array.Empty<T>();
    }
    public class Behaviour : Component { public bool isActiveAndEnabled; public bool enabled; }
    public class MonoBehaviour : Behaviour {}
    public class GameObject : Object
    {
        public Transform transform; public int layer; public bool activeSelf; public bool activeInHierarchy;
        public GameObject(string name = "") { this.name = name; transform = new Transform { gameObject = this }; }
        public T AddComponent<T>() where T : Component => default;
        public Component AddComponent(Type type) => default;
        public T GetComponent<T>() where T : Component => default;
        public Component GetComponent(Type type) => default;
        public T[] GetComponents<T>() where T : Component => Array.Empty<T>();
        public T GetComponentInChildren<T>(bool inactive = false) where T : Component => default;
        public T[] GetComponentsInChildren<T>(bool inactive = false) where T : Component => Array.Empty<T>();
        public void SetActive(bool active) {}
    }
    public class Transform : Component, IEnumerable
    {
        public Transform parent;
        public Vector3 localPosition, localScale, position, lossyScale, forward, up, right;
        public Quaternion localRotation, rotation;
        public int childCount;
        public Matrix4x4 localToWorldMatrix, worldToLocalMatrix;
        public Transform GetChild(int i) => default;
        public Transform Find(string name) => default;
        public void SetParent(Transform next, bool worldPositionStays = true) {}
        public Vector3 TransformPoint(Vector3 p) => p;
        public Vector3 InverseTransformPoint(Vector3 p) => p;
        public Vector3 TransformDirection(Vector3 p) => p;
        public Vector3 InverseTransformDirection(Vector3 p) => p;
        public void SetPositionAndRotation(Vector3 p, Quaternion q) {}
        public IEnumerator GetEnumerator() => Array.Empty<Transform>().GetEnumerator();
    }
    public struct Vector2
    {
        public float x, y;
        public Vector2(float x, float y) { this.x = x; this.y = y; }
        public static Vector2 zero => new(0, 0);
        public static Vector2 one => new(1, 1);
        public float sqrMagnitude => x * x + y * y;
        public float magnitude => MathF.Sqrt(sqrMagnitude);
        public static float Distance(Vector2 a, Vector2 b) => (a - b).magnitude;
        public static Vector2 operator +(Vector2 a, Vector2 b) => new(a.x + b.x, a.y + b.y);
        public static Vector2 operator -(Vector2 a, Vector2 b) => new(a.x - b.x, a.y - b.y);
        public static Vector2 operator *(Vector2 a, float b) => new(a.x * b, a.y * b);
        public static Vector2 operator /(Vector2 a, float b) => new(a.x / b, a.y / b);
    }
    public readonly record struct Vector2Int(int x, int y)
    {
        public static Vector2Int operator -(Vector2Int a, Vector2Int b) => new(a.x - b.x, a.y - b.y);
    }
    public readonly record struct Vector3Int(int x, int y, int z)
    {
        public static Vector3Int operator +(Vector3Int a, Vector3Int b) => new(a.x + b.x, a.y + b.y, a.z + b.z);
        public static Vector3Int operator -(Vector3Int a, Vector3Int b) => new(a.x - b.x, a.y - b.y, a.z - b.z);
    }
    public struct Vector3
    {
        public float x, y, z;
        public Vector3(float x, float y, float z) { this.x = x; this.y = y; this.z = z; }
        public static Vector3 zero => new(0, 0, 0);
        public static Vector3 one => new(1, 1, 1);
        public static Vector3 up => new(0, 1, 0);
        public static Vector3 down => -up;
        public static Vector3 right => new(1, 0, 0);
        public static Vector3 forward => new(0, 0, 1);
        public float this[int i] => i == 0 ? x : i == 1 ? y : z;
        public float sqrMagnitude => x * x + y * y + z * z;
        public float magnitude => MathF.Sqrt(sqrMagnitude);
        public Vector3 normalized => magnitude > 0 ? this / magnitude : zero;
        public void Normalize() => this = normalized;
        public static Vector3 Scale(Vector3 a, Vector3 b) => new(a.x * b.x, a.y * b.y, a.z * b.z);
        public static float Distance(Vector3 a, Vector3 b) => (a - b).magnitude;
        public static float Dot(Vector3 a, Vector3 b) => a.x * b.x + a.y * b.y + a.z * b.z;
        public static Vector3 Cross(Vector3 a, Vector3 b) => new(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x);
        public static Vector3 Lerp(Vector3 a, Vector3 b, float t) => a + (b - a) * Mathf.Clamp01(t);
        public static Vector3 ProjectOnPlane(Vector3 a, Vector3 n) => a - n * (Dot(a, n) / n.sqrMagnitude);
        public static Vector3 Min(Vector3 a, Vector3 b) => new(Math.Min(a.x, b.x), Math.Min(a.y, b.y), Math.Min(a.z, b.z));
        public static Vector3 Max(Vector3 a, Vector3 b) => new(Math.Max(a.x, b.x), Math.Max(a.y, b.y), Math.Max(a.z, b.z));
        public static Vector3 operator +(Vector3 a, Vector3 b) => new(a.x + b.x, a.y + b.y, a.z + b.z);
        public static Vector3 operator -(Vector3 a, Vector3 b) => new(a.x - b.x, a.y - b.y, a.z - b.z);
        public static Vector3 operator -(Vector3 a) => new(-a.x, -a.y, -a.z);
        public static Vector3 operator *(Vector3 a, float b) => new(a.x * b, a.y * b, a.z * b);
        public static Vector3 operator *(float b, Vector3 a) => a * b;
        public static Vector3 operator /(Vector3 a, float b) => a * (1f / b);
    }
    public struct Vector4
    {
        public float x, y, z, w;
        public Vector4(float x, float y, float z, float w) { this.x = x; this.y = y; this.z = z; this.w = w; }
        public static Vector4 zero => new(0, 0, 0, 0);
        public static implicit operator Vector4(Vector3 v) => new(v.x, v.y, v.z, 0);
        public static implicit operator Vector3(Vector4 v) => new(v.x, v.y, v.z);
        public static Vector4 operator *(Vector4 a, float b) => new(a.x * b, a.y * b, a.z * b, a.w * b);
        public float this[int i] { get => i == 0 ? x : i == 1 ? y : i == 2 ? z : w; set { if (i == 0) x = value; else if (i == 1) y = value; else if (i == 2) z = value; else w = value; } }
    }
    public struct Quaternion
    {
        public float x, y, z, w;
        public Quaternion(float x, float y, float z, float w) { this.x = x; this.y = y; this.z = z; this.w = w; }
        public static Quaternion identity => new(0, 0, 0, 1);
        public static Quaternion Euler(float x, float y, float z) => identity;
        public static Quaternion Euler(Vector3 v) => identity;
        public static Quaternion Inverse(Quaternion q) => identity;
        public static Quaternion FromToRotation(Vector3 a, Vector3 b) => identity;
        public static Quaternion LookRotation(Vector3 a, Vector3 b) => identity;
        public static Quaternion AngleAxis(float a, Vector3 b) => identity;
        public static Quaternion Slerp(Quaternion a, Quaternion b, float t) => identity;
        public static float Angle(Quaternion a, Quaternion b) => 0f;
        public static Quaternion operator *(Quaternion a, Quaternion b) => identity;
        public static Vector3 operator *(Quaternion a, Vector3 b) => b;
    }
    public struct Matrix4x4
    {
        public float m00, m01, m02, m03, m10, m11, m12, m13, m20, m21, m22, m23, m30, m31, m32, m33;
        public static Matrix4x4 identity => default;
        public static Matrix4x4 TRS(Vector3 p, Quaternion r, Vector3 s) => default;
        public float determinant => 1f;
        public Matrix4x4 inverse => default;
        public Vector4 GetColumn(int i) => default;
        public Vector3 MultiplyPoint(Vector3 v) => v;
        public Vector3 MultiplyPoint3x4(Vector3 v) => v;
        public Vector3 MultiplyVector(Vector3 v) => v;
        public static Matrix4x4 operator *(Matrix4x4 a, Matrix4x4 b) => default;
        public static Vector4 operator *(Matrix4x4 a, Vector4 b) => b;
    }
    public struct Bounds
    {
        public Vector3 center, size;
        public Bounds(Vector3 center, Vector3 size) { this.center = center; this.size = size; }
        public Vector3 extents => size / 2f;
        public Vector3 min => center - extents;
        public Vector3 max => center + extents;
        public void Expand(float amount) => size += Vector3.one * amount;
        public float SqrDistance(Vector3 p) => (p - Vector3.Max(min, Vector3.Min(max, p))).sqrMagnitude;
        public void Encapsulate(Bounds b) { var lo = Vector3.Min(min, b.min); var hi = Vector3.Max(max, b.max); center = (lo + hi) * 0.5f; size = hi - lo; }
    }
    public static class Mathf
    {
        public const float PI = MathF.PI, Deg2Rad = PI / 180f, Rad2Deg = 180f / PI;
        public static float Abs(float x) => MathF.Abs(x); public static int Abs(int x) => Math.Abs(x);
        public static float Min(params float[] a) => a.Min(); public static int Min(params int[] a) => a.Min();
        public static float Max(params float[] a) => a.Max(); public static int Max(params int[] a) => a.Max();
        public static float Clamp(float x, float a, float b) => Math.Clamp(x, a, b); public static int Clamp(int x, int a, int b) => Math.Clamp(x, a, b);
        public static float Clamp01(float x) => Clamp(x, 0f, 1f); public static float Lerp(float a, float b, float t) => a + (b - a) * Clamp01(t);
        public static float Sin(float x) => MathF.Sin(x); public static float Cos(float x) => MathF.Cos(x); public static float Tan(float x) => MathF.Tan(x);
        public static float Sqrt(float x) => MathF.Sqrt(x); public static float Pow(float a, float b) => MathF.Pow(a, b); public static float Exp(float a) => MathF.Exp(a);
        public static float Floor(float a) => MathF.Floor(a); public static int FloorToInt(float a) => (int)MathF.Floor(a); public static int CeilToInt(float a) => (int)MathF.Ceiling(a); public static int RoundToInt(float a) => (int)MathF.Round(a);
        public static float Repeat(float a, float b) => a - MathF.Floor(a / b) * b; public static float Acos(float a) => MathF.Acos(a); public static float Atan2(float a, float b) => MathF.Atan2(a, b);
        public static int NextPowerOfTwo(int n) { int v = 1; while (v < n) v *= 2; return v; }
        public static bool Approximately(float a, float b) => MathF.Abs(a - b) < 1e-6f;
        public static float GammaToLinearSpace(float value) => value <= 0.04045f ? value / 12.92f : MathF.Pow((value + 0.055f) / 1.055f, 2.4f);
    }
    public enum ColorSpace { Uninitialized = -1, Gamma = 0, Linear = 1 }
    public struct Color
    {
        public float r, g, b, a;
        public Color(float r, float g, float b, float a = 1f) { this.r = r; this.g = g; this.b = b; this.a = a; }
        public static Color gray => new(0.5f, 0.5f, 0.5f);
        public static Color white => new(1, 1, 1);
        public static Color black => new(0, 0, 0);
        public static Color clear => new(0, 0, 0, 0);
        public Color linear => new(Mathf.GammaToLinearSpace(r), Mathf.GammaToLinearSpace(g), Mathf.GammaToLinearSpace(b), a);
        public static Color Lerp(Color a, Color b, float t) => new(Mathf.Lerp(a.r, b.r, t), Mathf.Lerp(a.g, b.g, t), Mathf.Lerp(a.b, b.b, t), Mathf.Lerp(a.a, b.a, t));
        public static Color operator *(Color a, float b) => new(a.r * b, a.g * b, a.b * b, a.a * b);
        public static implicit operator Vector4(Color a) => new(a.r, a.g, a.b, a.a);
    }
    public struct Color32 { public byte r, g, b, a; public Color32(byte r, byte g, byte b, byte a) { this.r = r; this.g = g; this.b = b; this.a = a; } }
    public static class ColorUtility
    {
        public static bool TryParseHtmlString(string html, out Color color)
        {
            color = Color.white;
            if (html == null || html.Length != 7 || html[0] != '#' ||
                !uint.TryParse(html.Substring(1), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out uint rgb)) return false;
            color = new Color(((rgb >> 16) & 255) / 255f, ((rgb >> 8) & 255) / 255f, (rgb & 255) / 255f);
            return true;
        }
    }
    public static class JsonUtility
    {
        public static T FromJson<T>(string text) =>
            JsonSerializer.Deserialize<T>(text, new JsonSerializerOptions { IncludeFields = true });
    }
    public enum TextureFormat { RGBA32, RGBAHalf, RGHalf, RFloat, RGBAFloat }
    public enum FilterMode { Point, Bilinear, Trilinear }
    public enum TextureWrapMode { Repeat, Clamp }
    public enum CubemapFace { Unknown }
    public enum RenderTextureFormat { RFloat, RGHalf, ARGBHalf, ARGB32, DefaultHDR }
    public enum MeshTopology { Triangles }
    public enum DepthTextureMode { Depth = 1 }
    public class Texture : Object { public int width, height; public FilterMode filterMode; public TextureWrapMode wrapMode; public int anisoLevel; }
    public class Texture2D : Texture
    {
        public static int CreatedCount, RawUploadCount, ApplyCount, LastRawBytesLength;
        public TextureFormat format;
        public static Texture2D blackTexture, whiteTexture;
        public Texture2D(int w, int h, TextureFormat f = TextureFormat.RGBA32, bool mip = false, bool linear = false)
        {
            CreatedCount++; width = w; height = h; format = f;
        }
        public void SetPixelData(float[] data, int mip) {}
        public void SetPixels(Color[] data) {}
        public void SetPixels32(Color32[] data) {}
        public Color[] GetPixels() => Array.Empty<Color>();
        public void SetPixel(int x, int y, Color c) {}
        public Color GetPixel(int x, int y) => Color.white;
        public void Apply(bool updateMipmaps = true, bool makeNoLongerReadable = false) { ApplyCount++; }
        public void LoadRawTextureData(byte[] bytes) { RawUploadCount++; LastRawBytesLength = bytes?.Length ?? -1; }
    }
    public class Texture2DArray : Texture
    {
        public Texture2DArray(int w, int h, int d, TextureFormat f, bool mip, bool linear = false) {}
        public void SetPixels(Color[] data, int layer, int mip = 0) {}
        public void Apply(bool m = true, bool r = false) {}
    }
    public class RenderTexture : Texture
    {
        public TextureDimension dimension; public int volumeDepth; public bool useMipMap, autoGenerateMips;
        public RenderTexture(int w, int h, int depth, RenderTextureFormat format) {}
        public void Create() {} public void Release() {}
    }
    public struct RenderTextureDescriptor { public int width, height, depthBufferBits, msaaSamples; public bool bindMS; public RenderTextureFormat colorFormat; }
    public class Shader : Object
    {
        public static Shader Find(string name) => string.IsNullOrEmpty(name) ? default : new Shader { name = name };
        public static int PropertyToID(string name) => 0;
        public int FindPropertyIndex(string propName) => -1;
        public ShaderPropertyFlags GetPropertyFlags(int index) => ShaderPropertyFlags.None;
        public static void SetGlobalFloat(string k, float v) {}
        public static void SetGlobalTexture(string k, Texture v) {}
        public static void SetGlobalVector(string k, Vector4 v) {}
        public static void SetGlobalVectorArray(string k, Vector4[] v) {}
        public static void SetGlobalColor(string k, Color v) {}
        public static void SetGlobalMatrix(string k, Matrix4x4 v) {}
    }
    public class Material : Object
    {
        public Shader shader; public bool enableInstancing; public int renderQueue;
        public Vector2 mainTextureOffset; public Texture mainTexture;
        public Material(Shader shader) { this.shader = shader; } public Material(Material other) { shader = other?.shader; }
        public int FindPass(string pass) => -1;
        public void CopyPropertiesFromMaterial(Material other) {}
        public bool HasProperty(string k) => false;
        public void SetFloat(string k, float v) {} public float GetFloat(string k) => 0f;
        public void SetFloat(int id, float v) {}
        public void SetInt(string k, int v) {}
        public void SetMatrix(string k, Matrix4x4 v) {}
        public void SetColor(string k, Color v) {} public Color GetColor(string k) => Color.white;
        public void SetVector(string k, Vector4 v) {} public Vector4 GetVector(string k) => Vector4.zero;
        public void SetVectorArray(string k, Vector4[] v) {}
        public void SetTexture(string k, Texture v) {} public Texture GetTexture(string k) => default;
        public void SetTexture(int id, Texture v) {}
        public void SetTextureScale(string k, Vector2 v) {} public Vector2 GetTextureScale(string k) => Vector2.one;
        public void SetTextureOffset(string k, Vector2 v) {} public Vector2 GetTextureOffset(string k) => Vector2.zero;
        public void SetOverrideTag(string k, string v) {} public string GetTag(string k, bool searchFallbacks, string fallback = "") => fallback;
        public void EnableKeyword(string k) {} public void DisableKeyword(string k) {} public bool IsKeywordEnabled(string k) => false;
    }
    public class MaterialPropertyBlock
    {
        public readonly Dictionary<string, Texture> Textures = new();
        public readonly Dictionary<string, float> Floats = new();
        public readonly Dictionary<string, Vector4[]> VectorArrays = new();
        public void Clear() { Textures.Clear(); Floats.Clear(); VectorArrays.Clear(); }
        public void SetBuffer(string k, GraphicsBuffer v) {}
        public void SetInt(string k, int v) {}
        public void SetMatrix(string k, Matrix4x4 v) {}
        public void SetFloat(string k, float v) { Floats[k] = v; }
        public void SetFloatArray(string k, float[] v) {}
        public void SetTexture(string k, Texture v) { Textures[k] = v; }
        public void SetVector(string k, Vector4 v) {}
        public void SetVectorArray(string k, Vector4[] v) { VectorArrays[k] = (Vector4[])v.Clone(); }
    }
    public struct RenderParams
    {
        public Material material; public Camera camera; public MaterialPropertyBlock matProps; public bool receiveShadows; public Bounds worldBounds;
        public RenderParams(Material material) { this = default; this.material = material; }
    }
    public sealed class GraphicsBuffer : IDisposable
    {
        public enum Target { Structured }
        public int count;
        public GraphicsBuffer(Target target, int length, int stride) {}
        public void Dispose() {}
        public void SetData(Array source) {}
        public void SetData(Array source, int first, int offset, int length) {}
    }
    public class Mesh : Object
    {
        public bool isReadable; public int[] triangles = Array.Empty<int>(); public int subMeshCount;
        public Vector3[] vertices = Array.Empty<Vector3>(), normals = Array.Empty<Vector3>();
        public Vector2[] uv2 = Array.Empty<Vector2>(); public int vertexCount; public Bounds bounds;
        public void SetUVs(int channel, List<Vector4> values) {}
        public void SetUVs(int channel, List<Vector2> values) {}
        public void GetUVs(int channel, List<Vector2> values) {}
    }
    public class MeshFilter : Component { public Mesh sharedMesh; }
    public class Renderer : Component
    {
        public Material[] sharedMaterials = Array.Empty<Material>(); public Material sharedMaterial;
        public bool enabled, receiveShadows; public ShadowCastingMode shadowCastingMode;
        public Bounds bounds; public Matrix4x4 localToWorldMatrix;
        public void GetSharedMaterials(List<Material> result) {}
    }
    public class MeshRenderer : Renderer {}
    public class SkinnedMeshRenderer : Renderer { public Mesh sharedMesh; public Transform[] bones = Array.Empty<Transform>(); }
    public struct LOD { public float screenRelativeTransitionHeight; public Renderer[] renderers; public LOD(float h, Renderer[] r) { screenRelativeTransitionHeight = h; renderers = r; } }
    public class LODGroup : Behaviour { public float size; public Vector3 localReferencePoint; public LOD[] GetLODs() => Array.Empty<LOD>(); public void SetLODs(LOD[] v) {} public void RecalculateBounds() {} public void ForceLOD(int n) {} }
    public class Camera : Behaviour
    {
        public DepthTextureMode depthTextureMode; public static Camera main; public static Camera[] allCameras = Array.Empty<Camera>(); public static int allCamerasCount;
        public float[] layerCullDistances = new float[32]; public bool layerCullSpherical, useOcclusionCulling, orthographic;
        public float orthographicSize, fieldOfView, nearClipPlane, farClipPlane; public int cullingMask, pixelWidth, pixelHeight;
        public RenderTexture targetTexture; public Matrix4x4 worldToCameraMatrix, projectionMatrix;
        public static int GetAllCameras(Camera[] cameras) => 0;
        public Vector3 WorldToViewportPoint(Vector3 p) => p; public void CopyFrom(Camera c) {} public Matrix4x4 CalculateObliqueMatrix(Vector4 p) => default; public void Render() {}
    }
    public static class QualitySettings { public static float lodBias, shadowDistance, shadowCascade2Split; public static int maximumLODLevel, shadowCascades; public static ColorSpace activeColorSpace = ColorSpace.Linear; }
    public static class Graphics
    {
        public static int DrawMeshInstancedCount;
        public static MaterialPropertyBlock LastBlock;
        public static void RenderPrimitives(RenderParams draw, MeshTopology topology, int vertices, int count) {}
        public static void ExecuteCommandBuffer(CommandBuffer c) {}
        public static void DrawMeshInstanced(Mesh mesh, int subMesh, Material material, Matrix4x4[] matrices, int count, MaterialPropertyBlock block = null, ShadowCastingMode shadow = ShadowCastingMode.On, bool receive = true, int layer = 0, Camera camera = null)
        {
            DrawMeshInstancedCount++;
            LastBlock = block;
        }
        public static void Blit(Texture source, RenderTexture dest, Material mat, int pass = -1) {}
        public static void CopyTexture(Texture src, int se, int sm, Texture dst, int de, int dm) {}
        public static void CopyTexture(Texture src, int se, int sm, int sx, int sy, int sw, int sh, Texture dst, int de, int dm, int dx, int dy) {}
    }
    public class Collider : Behaviour { public bool isTrigger; }
    public class BoxCollider : Collider { public Vector3 center, size; }
    public class SphereCollider : Collider { public Vector3 center; public float radius; }
    public class CapsuleCollider : Collider { public Vector3 center; public float radius, height; public int direction; }
    public class TerrainCollider : Collider { public TerrainData terrainData; }
    public class TerrainData : Object { public int heightmapResolution; public Vector3 size; public void SetHeights(int x, int z, float[,] values) {} }
    public class Animator : Behaviour { public float speed; public RuntimeAnimatorController runtimeAnimatorController; public void Rebind() {} public void Play(string n, int layer, float time) {} public void Update(float dt) {} }
    public class RuntimeAnimatorController : Object { public AnimationClip[] animationClips = Array.Empty<AnimationClip>(); }
    public class AnimationClip : Object { public float length; public bool isLooping; public void SampleAnimation(GameObject go, float t) {} }
    public enum AudioDataLoadState { Unloaded, Loaded }
    public class AudioClip : Object { public AudioDataLoadState loadState; public int samples, frequency, channels; public float length; public bool LoadAudioData() => true; }
    public class AudioLowPassFilter : Behaviour { public float cutoffFrequency; }
    public class AudioSource : Behaviour { public Audio.AudioMixerGroup outputAudioMixerGroup; public AudioClip clip; public bool loop, playOnAwake, isPlaying; public float dopplerLevel, spatialBlend, volume, pitch, minDistance, maxDistance; public int timeSamples; public void Play() {} public void Stop() {} public void PlayOneShot(AudioClip c) {} }
    public enum AudioType { OGGVORBIS, WAV }
    public enum AudioClipLoadType { Streaming, DecompressOnLoad }
    public class Light : Behaviour { public Color color; public float intensity, shadowBias, shadowNormalBias, range; public LightType type; public LightShadows shadows; }
    public enum LightType { Directional, Point }
    public enum LightShadows { Soft, None, Hard }
    public enum FogMode { Exponential, ExponentialSquared, Linear }
    public static class RenderSettings { public static bool fog; public static FogMode fogMode; public static Color fogColor, ambientLight, ambientSkyColor, ambientEquatorColor, ambientGroundColor; public static float fogDensity, ambientIntensity; public static Material skybox; public static Light sun; public static AmbientMode ambientMode; }
    public static class GL { public static bool invertCulling; public static Matrix4x4 GetGPUProjectionMatrix(Matrix4x4 m, bool flip) => m; }
    public static class Debug { public static void LogWarning(object m) {} public static void LogError(object m, Object context = null) {} }
    public static class Time { public static int frameCount; public static float deltaTime, unscaledDeltaTime, time; }
    public static class Random { public static float value => 0.5f; public static int Range(int min, int max) => min; public static float Range(float min, float max) => min; }
    public static class Resources { public static T Load<T>(string s) where T : Object => default; }
    public struct Rect { public Rect(float x, float y, float w, float h) {} }
    public class Sprite : Object { public static Sprite Create(Texture2D tex, Rect r, Vector2 pivot, float ppu, uint extrude = 0, SpriteMeshType meshType = SpriteMeshType.FullRect, Vector4 border = default) => default; }
    public enum SpriteMeshType { FullRect, Tight }
    public struct Plane {}
    public static class GeometryUtility { public static Plane[] CalculateFrustumPlanes(Camera camera) => Array.Empty<Plane>(); public static bool TestPlanesAABB(Plane[] planes, Bounds bounds) => true; }
    public static class DynamicGI { public static void UpdateEnvironment() {} }
    public static class Application { public static string streamingAssetsPath = ""; }
    public static class SystemInfo { public static bool supportsInstancing = true; }
}
namespace UnityEngine.Rendering
{
    public enum TextureDimension { Tex2DArray }
    public class CommandBuffer : IDisposable
    {
        public void SetRenderTarget(RenderTexture t, int m, CubemapFace f, int slice) {}
        public void ClearRenderTarget(bool d, bool c, Color v) {}
        public void SetGlobalVector(string n, Vector4 v) {}
        public void SetGlobalFloat(string n, float v) {}
        public void DrawRenderer(Renderer r, Material m, int sub, int pass) {}
        public void Dispose() {}
    }
    public static class GraphicsSettings { public static Object currentRenderPipeline; public static bool useScriptableRenderPipelineBatching; }
    [Flags] public enum ShaderPropertyFlags { None = 0, HideInInspector = 1, PerRendererData = 2, NoScaleOffset = 4, Normal = 8, HDR = 16, Gamma = 32, NonModifiableTextureData = 64, MainTexture = 128, MainColor = 256 }
    public enum ShadowCastingMode { Off, On, TwoSided, ShadowsOnly }
    public enum RenderQueue { Geometry = 2000, AlphaTest = 2450, Transparent = 3000 }
    public enum BlendMode { Zero, One, DstColor, SrcColor, OneMinusDstColor, SrcAlpha, OneMinusSrcColor, DstAlpha, OneMinusDstAlpha, SrcAlphaSaturate, OneMinusSrcAlpha }
    public enum AmbientMode { Skybox, Trilight, Flat }
    public class ContextContainer { public T Get<T>() where T : new() => default; }
    public static class CoreUtils { public static Material CreateEngineMaterial(Shader shader) => default; public static void Destroy(Object value) {} }
    public static class Blitter { public static void BlitTexture(RasterCommandBuffer cmd, TextureHandle handle, Vector4 scale, Material material, int pass) {} }
    public class RasterCommandBuffer { public void DrawProcedural(Matrix4x4 matrix, Material material, int pass, MeshTopology topology, int vertices, int instances) {} }
    public class RTHandle { public Texture texture; public void Release() {} }
    public static class RTHandles { public static RTHandle Alloc(int width, int height, Experimental.Rendering.GraphicsFormat colorFormat) => default; }
}
namespace UnityEngine.Rendering.RenderGraphModule
{
    public enum AccessFlags { ReadWrite }
    public struct TextureHandle { public Texture texture; public static implicit operator Texture(TextureHandle h) => default; public bool IsValid() => false; }
    public class RasterGraphContext { public RasterCommandBuffer cmd; }
    public class Builder<T> : IDisposable { public void UseTexture(TextureHandle handle) {} public void SetRenderAttachment(TextureHandle handle, int slot, AccessFlags access = AccessFlags.ReadWrite) {} public void SetRenderFunc(Action<T, RasterGraphContext> fn) {} public void Dispose() {} }
    public class RenderGraph { public TextureHandle ImportTexture(RTHandle h) => default; public Builder<T> AddRasterRenderPass<T>(string name, out T data) where T : new() { data = default; return default; } }
}
namespace UnityEngine.Rendering.Universal
{
    public enum RenderPassEvent { BeforeRenderingTransparents, BeforeRenderingPostProcessing }
    public enum ScriptableRenderPassInput { Depth }
    public class UniversalCameraData { public Camera camera; public RenderTextureDescriptor cameraTargetDescriptor; }
    public class UniversalResourceData { public TextureHandle cameraDepthTexture, mainShadowsTexture, cameraColor; public TextureHandle activeColorTexture => default; }
    public struct RenderingData { public UniversalCameraData cameraData; }
    public abstract class ScriptableRendererFeature { public abstract void Create(); public abstract void AddRenderPasses(ScriptableRenderer renderer, ref RenderingData data); protected virtual void Dispose(bool disposing) {} }
    public abstract class ScriptableRenderPass { public bool requiresIntermediateTexture; public RenderPassEvent renderPassEvent; public void ConfigureInput(ScriptableRenderPassInput input) {} public abstract void RecordRenderGraph(RenderGraph graph, ContextContainer frame); }
    public class ScriptableRenderer { public void EnqueuePass(ScriptableRenderPass pass) {} }
    public static class UniversalRenderer { public static TextureHandle CreateRenderGraphTexture(RenderGraph graph, RenderTextureDescriptor desc, string name, bool clear, FilterMode filter) => default; }
}
namespace UnityEngine.Experimental.Rendering { public enum GraphicsFormat { R32_SFloat } }
namespace UnityEngine.Audio
{
    public class AudioMixerGroup { public AudioMixer audioMixer; }
    public class AudioMixer { public AudioMixerSnapshot FindSnapshot(string id) => default; }
    public class AudioMixerSnapshot { public void TransitionTo(float seconds) {} }
}
namespace UnityEngine.Events
{
    public class UnityEvent<T> { public void Invoke(T value) {} }
    public class UnityEvent<T, U> { public void Invoke(T value, U other) {} }
}
namespace UnityEngine.Networking
{
    using UnityEngine;
    public class DownloadHandler { public string text = ""; public byte[] data = Array.Empty<byte>(); }
    public class DownloadHandlerAudioClip : DownloadHandler { public AudioClip audioClip; public bool streamAudio; }
    public class DownloadHandlerBuffer : DownloadHandler {}
    public class UnityWebRequest : IDisposable
    {
        public enum Result { InProgress, Success, ConnectionError, ProtocolError, DataProcessingError }
        public static UnityWebRequest Get(string url) => default;
        public DownloadHandler downloadHandler; public Result result; public bool isDone; public string error; public int timeout;
        public void Abort() {} public void Dispose() {} public void SendWebRequest() {} public void SetRequestHeader(string name, string value) {}
    }
}
