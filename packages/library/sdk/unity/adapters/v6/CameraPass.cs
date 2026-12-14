        private sealed class CameraPass : ScriptableRenderPass
        {
            private readonly bool lens;
            internal CameraPass(bool dof)
            {
                lens = dof;
                renderPassEvent = RenderPassEvent.BeforeRenderingPostProcessing;
                requiresIntermediateTexture = true;
                if (dof) ConfigureInput(ScriptableRenderPassInput.Depth);
            }

            private sealed class Draw
            {
                internal Material material;
                internal int stage;
                internal TextureHandle source, aux, second, history;
            }

            public override void RecordRenderGraph(RenderGraph graph, ContextContainer frame)
            {
                var camera = frame.Get<UniversalCameraData>();
                var resources = frame.Get<UniversalResourceData>();
                if (!AshfoxWorldHandle.VolumeWorlds.TryGetValue(camera.camera, out var world)) return;
                var desc = camera.cameraTargetDescriptor;
                var view = world.PrepareLens(camera.camera, desc.width, desc.height);
                var source = resources.activeColorTexture;
                var output = Target(desc.width, desc.height, lens ? "Ashfox DoF" : "Ashfox exposure");
                if (lens) Dof(); else Exposure();
                resources.cameraColor = output;

                TextureHandle Target(int w, int h, string name)
                {
                    desc.width = w;
                    desc.height = h;
                    desc.depthBufferBits = 0;
                    desc.msaaSamples = 1;
                    desc.bindMS = false;
                    desc.colorFormat = RenderTextureFormat.ARGBHalf;
                    return UniversalRenderer.CreateRenderGraphTexture(graph, desc, name, false, FilterMode.Bilinear);
                }

                TextureHandle Adapt(string name, int stage, TextureHandle input, AshfoxWorldHandle.CameraFrame.History pair)
                {
                    var previous = pair.valid ? graph.ImportTexture(pair.Previous) : default;
                    var next = graph.ImportTexture(pair.Advance());
                    Submit(graph, resources, view, name, stage, input, next, history: previous);
                    return next;
                }

                void Dof()
                {
                    var focus = view.tracking ? Adapt("Ashfox focus", 0, source, view.focus) : default;
                    TextureHandle Field(string name) => Target(view.fieldWidth, view.fieldHeight, name);
                    var near = Field("Near CoC");
                    var far = Field("Far CoC");
                    Submit(graph, resources, view, "Ashfox split", 1, source, near, far, history: focus);
                    var foreground = Field("Foreground");
                    var background = Field("Background");
                    Submit(graph, resources, view, "Ashfox gather", 2, near, foreground, background, far);
                    Submit(graph, resources, view, "Ashfox resolve", 3, source, output, default, foreground, background, focus);
                }

                void Exposure()
                {
                    TextureHandle ev = default;
                    if (view.automatic)
                    {
                        var meter = Target((view.meterWidth+3)/4, (view.meterHeight+3)/4, "Log luminance");
                        Submit(graph, resources, view, "Ashfox meter", 4, source, meter);
                        ev = Adapt("Ashfox adaptation", 5, meter, view.exposure);
                    }
                    Submit(graph, resources, view, "Ashfox exposure", 6, source, output, history: ev);
                }
            }

            private static void Submit(RenderGraph graph, UniversalResourceData resources,
                AshfoxWorldHandle.CameraFrame view, string name, int stage, TextureHandle input, TextureHandle target,
                TextureHandle other = default, TextureHandle aux = default,
                TextureHandle second = default, TextureHandle history = default)
            {
                using var pass = graph.AddRasterRenderPass<Draw>(name, out var draw);
                draw.material = view.MaterialFor(stage);
                draw.stage = stage;
                draw.source = input;
                draw.aux = aux;
                draw.second = second;
                draw.history = history;
                pass.UseTexture(input);
                if (stage == 0 || stage == 1 || stage == 3) pass.UseTexture(resources.cameraDepthTexture);
                if (aux.IsValid()) pass.UseTexture(aux);
                if (second.IsValid()) pass.UseTexture(second);
                if (history.IsValid()) pass.UseTexture(history);
                pass.SetRenderAttachment(target, 0);
                if (other.IsValid()) pass.SetRenderAttachment(other, 1);
                pass.SetRenderFunc(static (Draw d, RasterGraphContext ctx) =>
                {
                    var m = d.material;
                    if (d.aux.IsValid()) m.SetTexture("_Auxiliary", d.aux);
                    if (d.second.IsValid()) m.SetTexture("_Second", d.second);
                    if (d.history.IsValid()) m.SetTexture("_History", d.history);
                    m.SetFloat("_HasHistory", d.history.IsValid() ? 1 : 0);
                    Blitter.BlitTexture(ctx.cmd, d.source, new Vector4(1, 1, 0, 0), m, d.stage);
                });
            }
        }
