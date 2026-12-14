using System;
using UnityEngine.Rendering.RenderGraphModule;

namespace UnityEngine
{
    public enum MeshTopology { Triangles }
    public enum DepthTextureMode { Depth = 1 }
    public readonly record struct Vector2Int(int x, int y)
    {
        public static Vector2Int operator -(Vector2Int a, Vector2Int b) => new(a.x-b.x, a.y-b.y);
    }
    public struct RenderParams
    {
        public Material material;
        public Camera camera;
        public MaterialPropertyBlock matProps;
        public bool receiveShadows;
        public Bounds worldBounds;
        public RenderParams(Material material) { this = default; this.material = material; }
    }
    public sealed class GraphicsBuffer : IDisposable
    {
        public enum Target { Structured }
        public static int live;
        public int count;
        public GraphicsBuffer(Target target, int length, int stride) { count = length; live++; }
        public void Dispose() => live--;
        public void SetData(Array source) => SetData(source, 0, 0, source.Length);
        public void SetData(Array source, int first, int offset, int length)
        {
            if (offset + length > count || first + length > source.Length)
                throw new IndexOutOfRangeException();
        }
    }
    public struct RenderTextureDescriptor
    {
        public int width, height, depthBufferBits, msaaSamples;
        public RenderTextureFormat colorFormat;
    }
}

namespace UnityEngine.Rendering
{
    public class ContextContainer { public T Get<T>() where T : new() => new T(); }
    public static class CoreUtils
    {
        public static Material CreateEngineMaterial(Shader shader) => new Material(shader);
        public static void Destroy(Object value) => Object.Destroy(value);
    }
    public static class Blitter
    {
        public static void BlitTexture(RasterCommandBuffer cmd, TextureHandle handle, Vector4 scale, Material material, int pass) {}
    }
    public class RasterCommandBuffer
    {
        public void DrawProcedural(Matrix4x4 matrix, Material material, int pass, MeshTopology topology, int vertices, int instances) {}
    }
}

namespace UnityEngine.Rendering.RenderGraphModule
{
    public enum AccessFlags { ReadWrite }
    public struct TextureHandle { public bool IsValid() => true; }
    public class RasterGraphContext { public RasterCommandBuffer cmd; }
    public class Builder<T> : IDisposable
    {
        public void UseTexture(TextureHandle handle) {}
        public void SetRenderAttachment(TextureHandle handle, int slot, AccessFlags access = AccessFlags.ReadWrite) {}
        public void SetRenderFunc(Action<T,RasterGraphContext> fn) {}
        public void Dispose() {}
    }
    public class RenderGraph
    {
        public Builder<T> AddRasterRenderPass<T>(string name, out T data) where T : new()
        {
            data = new T();
            return new Builder<T>();
        }
    }
}

namespace UnityEngine.Rendering.Universal
{
    public enum RenderPassEvent { BeforeRenderingTransparents }
    public enum ScriptableRenderPassInput { Depth }
    public class UniversalCameraData { public Camera camera; public RenderTextureDescriptor cameraTargetDescriptor; }
    public class UniversalResourceData { public TextureHandle cameraDepthTexture, mainShadowsTexture, activeColorTexture; }
    public struct RenderingData { public UniversalCameraData cameraData; }
    public abstract class ScriptableRendererFeature
    {
        public abstract void Create();
        public abstract void AddRenderPasses(ScriptableRenderer renderer, ref RenderingData data);
        protected virtual void Dispose(bool disposing) {}
    }
    public abstract class ScriptableRenderPass
    {
        public RenderPassEvent renderPassEvent;
        public void ConfigureInput(ScriptableRenderPassInput input) {}
        public abstract void RecordRenderGraph(RenderGraph graph, ContextContainer frame);
    }
    public class ScriptableRenderer { public void EnqueuePass(ScriptableRenderPass pass) {} }
    public static class UniversalRenderer
    {
        public static TextureHandle CreateRenderGraphTexture(RenderGraph graph, RenderTextureDescriptor desc,
            string name, bool clear, FilterMode filter) => default;
    }
}
