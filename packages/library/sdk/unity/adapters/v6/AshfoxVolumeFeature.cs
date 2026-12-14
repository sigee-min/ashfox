using UnityEngine;
using UnityEngine.Rendering;
using UnityEngine.Rendering.RenderGraphModule;
using UnityEngine.Rendering.Universal;

namespace Ashfox.Runtime
{
    public sealed class AshfoxVolumeFeature : ScriptableRendererFeature
    {
        // @ashfox:camera-pass
#if UNITY_6000_0_OR_NEWER
        // @ashfox:ssr-pass
        private SsrPass _ssr;
#endif
        private VolumePass _pass;
        private CameraPass _dof, _exposure;
        public override void Create()
        {
            _pass?.Dispose();
#if UNITY_6000_0_OR_NEWER
            _ssr?.Dispose();
            _ssr = new SsrPass();
#endif
            _dof = new CameraPass(true);
            _exposure = new CameraPass(false);
            _pass = new VolumePass { renderPassEvent = RenderPassEvent.BeforeRenderingTransparents };
            _pass.ConfigureInput(ScriptableRenderPassInput.Depth);
        }

        public override void AddRenderPasses(ScriptableRenderer renderer, ref RenderingData data)
        {
            if (!AshfoxWorldHandle.VolumeWorlds.TryGetValue(data.cameraData.camera, out var world)) return;
            if (world.HasVolume) renderer.EnqueuePass(_pass);
#if UNITY_6000_0_OR_NEWER
            if (world.SsrTier.ssrScale > 0) renderer.EnqueuePass(_ssr);
#endif
            if (world.HasDof) renderer.EnqueuePass(_dof);
            if (world.HasLens) renderer.EnqueuePass(_exposure);
        }
        protected override void Dispose(bool disposing)
        {
            _pass?.Dispose();
#if UNITY_6000_0_OR_NEWER
            _ssr?.Dispose();
#endif
        }

        private sealed class VolumePass : ScriptableRenderPass
        {
            private readonly Material _material = CoreUtils.CreateEngineMaterial(Shader.Find("Hidden/Ashfox/Volume"));
            internal void Dispose() => CoreUtils.Destroy(_material);
            private sealed class PassData
            {
                internal TextureHandle source;
                internal Material material;
            }

            public override void RecordRenderGraph(RenderGraph graph, ContextContainer frame)
            {
                var camera = frame.Get<UniversalCameraData>();
                var resources = frame.Get<UniversalResourceData>();
                if (!AshfoxWorldHandle.VolumeWorlds.TryGetValue(camera.camera, out var world)) return;
                world.PrepareVolume(_material);
                var desc = camera.cameraTargetDescriptor;
                desc.width = Mathf.Max(1, Mathf.CeilToInt(desc.width * world.VolumeScale));
                desc.height = Mathf.Max(1, Mathf.CeilToInt(desc.height * world.VolumeScale));
                desc.depthBufferBits = 0;
                desc.msaaSamples = 1;
                desc.colorFormat = RenderTextureFormat.ARGBHalf;
                var low = UniversalRenderer.CreateRenderGraphTexture(graph, desc, "Ashfox scattering", false, FilterMode.Bilinear);
                using (var pass = graph.AddRasterRenderPass<PassData>("Ashfox shafts and halos", out var data))
                {
                    data.material = _material;
                    pass.UseTexture(resources.cameraDepthTexture);
                    if (resources.mainShadowsTexture.IsValid()) pass.UseTexture(resources.mainShadowsTexture);
                    pass.SetRenderAttachment(low, 0);
                    pass.SetRenderFunc(static (PassData d, RasterGraphContext ctx) =>
                        ctx.cmd.DrawProcedural(Matrix4x4.identity, d.material, 0, MeshTopology.Triangles, 3, 1));
                }
                using (var pass = graph.AddRasterRenderPass<PassData>("Ashfox composite", out var data))
                {
                    data.material = _material;
                    data.source = low;
                    pass.UseTexture(low);
                    pass.SetRenderAttachment(resources.activeColorTexture, 0, AccessFlags.ReadWrite);
                    pass.SetRenderFunc(static (PassData d, RasterGraphContext ctx) =>
                        Blitter.BlitTexture(ctx.cmd, d.source, new Vector4(1, 1, 0, 0), d.material, 1));
                }
            }
        }
    }
}
