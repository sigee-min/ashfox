        private sealed class SsrPass : ScriptableRenderPass
        {
            private readonly Material material = CoreUtils.CreateEngineMaterial(Shader.Find("Hidden/Ashfox/Ssr"));
            private static readonly int[] Levels = { @LEVEL_IDS@ };
            internal SsrPass()
            {
                renderPassEvent = RenderPassEvent.AfterRenderingTransparents;
                requiresIntermediateTexture = true;
                ConfigureInput(ScriptableRenderPassInput.Depth);
            }
            internal void Dispose() => CoreUtils.Destroy(material);
            private sealed class Receivers { internal RendererListHandle list; }
            private sealed class Draw
            {
                internal Material material;
                internal int stage;
                internal TextureHandle input, normals, depth;
                internal TextureHandle[] pyramid;
                internal Vector4 limits;
            }

            private static void DepthNormals(RenderGraph graph, ContextContainer frame, TextureHandle normals, TextureHandle depth)
            {
                var camera = frame.Get<UniversalCameraData>().camera;
                var desc = new UnityEngine.Rendering.RendererUtils.RendererListDesc(new ShaderTagId("DepthNormals"),
                    frame.Get<UniversalRenderingData>().cullResults, camera)
                {
                    renderQueueRange = RenderQueueRange.all,
                    sortingCriteria = SortingCriteria.CommonOpaque
                };
                using var pass = graph.AddRasterRenderPass<Receivers>("Ashfox SSR receivers", out var data);
                data.list = graph.CreateRendererList(desc);
                pass.UseRendererList(data.list);
                pass.SetRenderAttachment(normals, 0);
                pass.SetRenderAttachmentDepth(depth);
                pass.SetRenderFunc(static (Receivers d, RasterGraphContext ctx) => ctx.cmd.DrawRendererList(d.list));
            }

            public override void RecordRenderGraph(RenderGraph graph, ContextContainer frame)
            {
                if (material == null) return;
                var camera = frame.Get<UniversalCameraData>();
                var resources = frame.Get<UniversalResourceData>();
                if (!AshfoxWorldHandle.VolumeWorlds.TryGetValue(camera.camera, out var world)) return;
                var tier = world.SsrTier;
                var desc = camera.cameraTargetDescriptor;
                int width = desc.width, height = desc.height;
                desc.msaaSamples = 1;
                desc.bindMS = false;
                desc.colorFormat = RenderTextureFormat.Depth;
                desc.depthBufferBits = 32;
                var depth = UniversalRenderer.CreateRenderGraphTexture(graph, desc, "Ashfox surface depth", true);
                desc.depthBufferBits = 0;
                desc.colorFormat = RenderTextureFormat.ARGBHalf;
                var normals = UniversalRenderer.CreateRenderGraphTexture(graph, desc, "Ashfox normals and weight", true);
                DepthNormals(graph, frame, normals, depth);
                var pyramid = new TextureHandle[tier.ssrHizLevels];
                var input = resources.cameraDepthTexture;
                desc.colorFormat = RenderTextureFormat.RFloat;
                for (int i = 0; i < pyramid.Length; ++i)
                {
                    desc.width = (desc.width + 1) / 2;
                    desc.height = (desc.height + 1) / 2;
                    pyramid[i] = UniversalRenderer.CreateRenderGraphTexture(graph, desc, "Ashfox Hi-Z", false);
                    Submit("Ashfox Hi-Z", i == 0 ? 0 : 1, input, pyramid[i]);
                    input = pyramid[i];
                }
                desc.width = Mathf.CeilToInt(width * tier.ssrScale);
                desc.height = Mathf.CeilToInt(height * tier.ssrScale);
                desc.colorFormat = RenderTextureFormat.ARGBHalf;
                var trace = UniversalRenderer.CreateRenderGraphTexture(graph, desc, "Ashfox reflections", false, FilterMode.Bilinear);
                Submit("Ashfox SSR trace", 2, resources.activeColorTexture, trace);
                Submit("Ashfox bilateral composite", 3, trace, resources.activeColorTexture);

                void Submit(string name, int stage, TextureHandle source, TextureHandle target)
                {
                    using var pass = graph.AddRasterRenderPass<Draw>(name, out var data);
                    data.stage = stage;
                    data.input = source;
                    data.material = material;
                    pass.UseTexture(source);
                    if (stage != 1) { data.depth = depth; pass.UseTexture(depth); }
                    if (stage >= 2)
                    {
                        data.normals = normals;
                        pass.UseTexture(normals);
                        pass.UseTexture(resources.cameraDepthTexture);
                    }
                    if (stage == 2)
                    {
                        data.pyramid = pyramid;
                        data.limits = new Vector4(width, height, tier.ssrMaxIterations, tier.ssrRefineSteps);
                        foreach (var level in pyramid) pass.UseTexture(level);
                    }
                    pass.SetRenderAttachment(target, 0, stage == 3 ? AccessFlags.ReadWrite : AccessFlags.Write);
                    pass.SetRenderFunc(static (Draw d, RasterGraphContext ctx) => Render(d, ctx));
                }
            }

            private static void Render(Draw d, RasterGraphContext ctx)
            {
                var m = d.material;
                if (d.depth.IsValid()) m.SetTexture("_SurfaceDepth", d.depth);
                if (d.normals.IsValid()) m.SetTexture("_Receivers", d.normals);
                if (d.pyramid != null)
                {
                    m.SetVector("_TraceLimits", d.limits);
                    m.SetInt("_Top", d.pyramid.Length - 1);
                    for (int i = 0; i < Levels.Length; i++)
                        m.SetTexture(Levels[i], d.pyramid[Mathf.Min(i, d.pyramid.Length - 1)]);
                }
                Blitter.BlitTexture(ctx.cmd, d.input, new Vector4(1, 1, 0, 0), m, d.stage);
            }
        }
