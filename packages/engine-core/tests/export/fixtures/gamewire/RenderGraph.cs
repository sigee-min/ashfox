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
        public bool bindMS; public RenderTextureFormat colorFormat;
    }
}

namespace UnityEngine.Rendering
{
    public class ContextContainer
    {
        private readonly System.Collections.Generic.Dictionary<Type,object> entries = new();
        public T Get<T>() where T : new()
        {
            if (!entries.ContainsKey(typeof(T))) entries.Add(typeof(T),new T());
            return (T)entries[typeof(T)];
        }
    }
    public static class CoreUtils
    {
        public static Material CreateEngineMaterial(Shader shader) => new Material(shader);
        public static void Destroy(Object value) => Object.Destroy(value);
    }
    public static class Blitter
    {
        public static readonly System.Collections.Generic.List<(int stage,float history)> stages = new();
        public static void BlitTexture(RasterCommandBuffer cmd, TextureHandle handle, Vector4 scale, Material material, int pass)
        {
            stages.Add((pass,material.GetFloat("_HasHistory")));
        }
    }
    public class RasterCommandBuffer
    {
        public void DrawProcedural(Matrix4x4 matrix, Material material, int pass, MeshTopology topology, int vertices, int instances) {}
    }
}

namespace UnityEngine.Rendering.RenderGraphModule
{
    public enum AccessFlags { ReadWrite }
    public struct TextureHandle {
        public Texture texture;
        public static implicit operator Texture(TextureHandle h) => h.texture;
        public bool IsValid() => texture != null;
    }
    public class RasterGraphContext { public RasterCommandBuffer cmd; }
    public class Builder<T> : IDisposable
    {
        internal T data;
        public void UseTexture(TextureHandle handle) { if (!handle.IsValid()) throw new Exception("invalid input"); }
        public void SetRenderAttachment(TextureHandle handle, int slot, AccessFlags access = AccessFlags.ReadWrite) {}
        public void SetRenderFunc(Action<T,RasterGraphContext> fn) => fn(data,new RasterGraphContext {cmd=new RasterCommandBuffer()});
        public void Dispose() {}
    }
    public class RenderGraph
    {
        public TextureHandle ImportTexture(RTHandle h) => new TextureHandle { texture = h.texture };
        public Builder<T> AddRasterRenderPass<T>(string name, out T data) where T : new()
        {
            data = new T();
            return new Builder<T> {data=data};
        }
    }
}

namespace UnityEngine.Rendering.Universal
{
    public enum RenderPassEvent { BeforeRenderingTransparents, BeforeRenderingPostProcessing }
    public enum ScriptableRenderPassInput { Depth }
    public class UniversalCameraData { public Camera camera; public RenderTextureDescriptor cameraTargetDescriptor; }
    public class UniversalResourceData { public TextureHandle cameraDepthTexture, mainShadowsTexture, cameraColor; public TextureHandle activeColorTexture => cameraColor; }
    public struct RenderingData { public UniversalCameraData cameraData; }
    public abstract class ScriptableRendererFeature
    {
        public abstract void Create();
        public abstract void AddRenderPasses(ScriptableRenderer renderer, ref RenderingData data);
        protected virtual void Dispose(bool disposing) {}
    }
    public abstract class ScriptableRenderPass
    {
        public bool requiresIntermediateTexture; public RenderPassEvent renderPassEvent;
        public void ConfigureInput(ScriptableRenderPassInput input) {}
        public abstract void RecordRenderGraph(RenderGraph graph, ContextContainer frame);
    }
    public class ScriptableRenderer {
        public readonly System.Collections.Generic.List<ScriptableRenderPass> queue = new();
        public void EnqueuePass(ScriptableRenderPass pass) => queue.Add(pass);
    }
    public static class UniversalRenderer
    {
        public static TextureHandle CreateRenderGraphTexture(RenderGraph graph, RenderTextureDescriptor desc,
            string name, bool clear, FilterMode filter) =>
                new TextureHandle { texture = new RenderTexture(desc.width, desc.height, 0, desc.colorFormat) };
    }
}

namespace UnityEngine.Experimental.Rendering
{
    public enum GraphicsFormat { R32_SFloat }
}

namespace UnityEngine.Rendering
{
    public class RTHandle
    {
        public Texture texture;
        public void Release() { texture = null; RTHandles.live--; }
    }
    public static class RTHandles
    {
        public static int live;
        public static RTHandle Alloc(int width, int height, Experimental.Rendering.GraphicsFormat colorFormat)
        {
            live++;
            return new RTHandle { texture = new RenderTexture(width,height,0,RenderTextureFormat.RFloat) };
        }
    }
}

namespace UnityEngine.Audio
{
    public class AudioMixerGroup { public AudioMixer audioMixer = new AudioMixer(); }
    public class AudioMixer
    {
        public string active;
        public AudioMixerSnapshot FindSnapshot(string id) => new AudioMixerSnapshot { mixer = this, name = id };
    }
    public class AudioMixerSnapshot
    {
        public AudioMixer mixer;
        public string name;
        public void TransitionTo(float seconds) => mixer.active = name;
    }
}
