//! Current-frame cloud transport and full-resolution aerial fog with AgX.

use crate::AERIAL_CLEAR_AIR_M;
use crate::atmosphere::SKY_TABLE_TEXELS;
use bevy::app::App;
use bevy::asset::{Assets, Handle};
use bevy::camera::Exposure;
use bevy::core_pipeline::FullscreenShader;
use bevy::core_pipeline::core_3d::main_transparent_pass_3d;
use bevy::core_pipeline::schedule::{Core3d, Core3dSystems};
use bevy::core_pipeline::tonemapping::tonemapping;
use bevy::ecs::component::Component;
use bevy::ecs::entity::Entity;
use bevy::ecs::error::BevyError;
use bevy::ecs::query::With;
use bevy::ecs::resource::Resource;
use bevy::ecs::schedule::IntoScheduleConfigs;
use bevy::ecs::system::{Commands, Query, Res, ResMut};
use bevy::image::Image;
use bevy::math::Vec4;
use bevy::pbr::{DistanceFog, FogMeta, GpuFog, ViewFogUniformOffset, main_transmissive_pass_3d};
use bevy::post_process::bloom::{BloomPlugin, bloom as bloom_pass};
use bevy::render::camera::ExtractedCamera;
use bevy::render::extract_component::{
    ComponentUniforms, DynamicUniformIndex, ExtractComponent, ExtractComponentPlugin,
    UniformComponentPlugin,
};
use bevy::render::render_asset::RenderAssets;
use bevy::render::render_resource::binding_types::{
    sampler, texture_2d, texture_depth_2d, texture_depth_2d_multisampled, uniform_buffer,
};
use bevy::render::render_resource::{
    BindGroup, BindGroupEntries, BindGroupLayoutDescriptor, BindGroupLayoutEntries,
    CachedRenderPipelineId, Canonical, ColorTargetState, ColorWrites, Extent3d, FilterMode,
    FragmentState, Operations, PipelineCache, RenderPassColorAttachment, RenderPassDescriptor,
    RenderPipeline, RenderPipelineDescriptor, Sampler, SamplerBindingType, SamplerDescriptor,
    ShaderStages, ShaderType, Specializer, SpecializerKey, TextureDescriptor, TextureDimension,
    TextureFormat, TextureSampleType, TextureUsages, TextureView, TextureViewDescriptor, Variants,
};
use bevy::render::render_resource::{
    BlendComponent, BlendFactor, BlendOperation, BlendState, Buffer, BufferDescriptor, BufferUsages,
};
use bevy::render::render_resource::{
    CachedComputePipelineId, ComputePassDescriptor, ComputePipelineDescriptor,
    StorageTextureAccess, TextureViewDimension, binding_types::texture_storage_2d_array,
};
use bevy::render::renderer::{RenderContext, RenderDevice, ViewQuery};
use bevy::render::texture::{GpuImage, TextureCache};
use bevy::render::view::ViewDepthStencilTexture;
use bevy::render::view::{Msaa, ViewTarget, ViewUniform, ViewUniformOffset, ViewUniforms};
use bevy::render::{Render, RenderApp, RenderStartup, RenderSystems};
use bevy::shader::{Shader, ShaderDefVal};

/// Combined canonical WGSL source (`agx.wgsl` + `atmosphere.wgsl` + 40 m aerial fog wrapper).
pub const ASHFOX_AERIAL_AGX_WGSL: &str = concat!(
    include_str!("agx.wgsl"),
    "\n",
    include_str!("atmosphere.wgsl"),
    "\n",
    include_str!("aerial_agx.wgsl")
);

/// Per-camera uniform parameters for [`AshfoxAerialAgxPass`].
#[derive(Component, ExtractComponent, Clone, Copy, Debug, PartialEq, ShaderType)]
#[extract_app(RenderApp)]
#[require(CameraMedium)]
pub struct AshfoxAerialAgxSettings {
    /// `xyz` = fog linear RGB, `w` = fog enabled (`1.0` or `0.0`).
    pub fog_color: Vec4,
    /// `x` = density (`m^-1`), `y` = height falloff (`m^-1`), `z` = mist altitude (`m`), `w` = mist density (`m^-1`).
    pub fog_params: Vec4,
    /// `x` = ref_y (`m`), `y` = clear_air_m (`40.0`), `z` = exposure_mul (`1.0`), `w` = has_depth (`1.0` or `0.0`).
    pub view_params: Vec4,
    /// `xyz` = sun direction toward sky, `w` = `mie_halo`.
    pub sky_sun_dir: Vec4,
    /// `xyz` = sky-scaled linear sun color, `w` = `alpenglow`.
    pub sky_sun_color: Vec4,
    /// Direct normal illuminance in RGB lux.
    pub direct_normal: Vec4,
    /// `xyz` = zenith tint linear, `w` = `rain_haze`.
    pub sky_zenith: Vec4,
    /// `xyz` = cosine-weighted mean radiance, `w` = `cloud_coverage`.
    pub sky_mean: Vec4,
    /// `xyz` = haze linear, `w` = `cloud_density`.
    pub sky_haze: Vec4,
    /// `xyz` = ground bounce linear, `w` = `cloud_contrast`.
    pub sky_ground: Vec4,
    /// `x` = `cloud_altitude` (m), `y` = sky enabled (`1.0` or `0.0`), `z` = daylight, `w` = reserved.
    pub sky_extra: Vec4,
    /// `x` = saturation (`1.0` neutral), `y` = shadow fade (`0.0` neutral), `z` = highlight fade (`0.0` neutral), `w` = contrast (`1.0` neutral).
    pub grade_params: Vec4,
    /// The sky table of [`SkyTable`](crate::SkyTable): three terms by elevation, then the sun disc.
    pub sky_table: [Vec4; SKY_TABLE_TEXELS],
}

impl Default for AshfoxAerialAgxSettings {
    fn default() -> Self {
        Self {
            fog_color: Vec4::ZERO,
            fog_params: Vec4::ZERO,
            view_params: Vec4::new(0.0, AERIAL_CLEAR_AIR_M, 1.0, 0.0),
            sky_sun_dir: Vec4::new(0.0, 1.0, 0.0, 0.36),
            sky_sun_color: Vec4::ZERO,
            direct_normal: Vec4::ZERO,
            sky_zenith: Vec4::ZERO,
            sky_mean: Vec4::ZERO,
            sky_haze: Vec4::ZERO,
            sky_ground: Vec4::ZERO,
            sky_extra: Vec4::ZERO,
            grade_params: Vec4::new(1.0, 0.0, 0.0, 1.0),
            sky_table: [Vec4::ZERO; SKY_TABLE_TEXELS],
        }
    }
}

// The camera medium accompanies the existing sky uniform only in the render world.
#[derive(Component, Clone, Copy, Default)]
pub(crate) struct CameraMedium {
    pub(crate) extinction: Vec4,
    pub(crate) albedo: Vec4,
}

#[derive(Component, Clone, ShaderType)]
pub(crate) struct AerialUniform {
    sky: AshfoxAerialAgxSettings,
    water_extinction: Vec4,
}

impl bevy::render::sync_component::SyncComponent<RenderApp> for CameraMedium {
    type Target = (AerialUniform, DistanceFog);
}

impl ExtractComponent<RenderApp> for CameraMedium {
    type QueryData = (
        Option<&'static AshfoxAerialAgxSettings>,
        &'static Self,
        Option<&'static Exposure>,
    );
    type QueryFilter = ();
    type Out = (AerialUniform, DistanceFog);

    fn extract_component(
        (sky, medium, exposure): (Option<&AshfoxAerialAgxSettings>, &Self, Option<&Exposure>),
    ) -> Option<Self::Out> {
        let sky = *sky?;
        let sun = sky.direct_normal.truncate() * (sky.sky_sun_dir.y.max(0.) / std::f32::consts::PI);
        let scatter = medium.albedo.truncate()
            * (sky.sky_mean.truncate() + sun)
            * exposure.map_or(1., Exposure::exposure);
        let extinction = medium.extinction.truncate();
        // Keep the mesh key stable from loading through the first dive. Dry
        // cameras have zero extinction and zero fog coverage in the render world.
        let fog = DistanceFog {
            color: bevy::color::Color::linear_rgba(
                scatter.x,
                scatter.y,
                scatter.z,
                medium.extinction.w,
            ),
            falloff: bevy::pbr::FogFalloff::Atmospheric {
                extinction,
                inscattering: extinction,
            },
            ..Default::default()
        };
        Some((
            AerialUniform {
                sky,
                water_extinction: medium.extinction,
            },
            fog,
        ))
    }
}

/// Up to four live posed rings for the current camera composite.
#[derive(Component, ExtractComponent, Clone, Copy, ShaderType, Default)]
#[extract_app(RenderApp)]
pub struct AshfoxShockWaves {
    /// Pairs of world center/radius and unit normal/screen displacement in pixels.
    pub rows: [Vec4; 8],
}

/// Only the generated map is writable. A caller-provided environment stays untouched.
#[derive(Component, Clone, ExtractComponent)]
#[extract_app(RenderApp)]
pub(crate) struct SkyProbe(pub Handle<Image>);

#[derive(Resource)]
struct AerialAgxPipeline {
    probe_layout: BindGroupLayoutDescriptor,
    probe: CachedComputePipelineId,
    waves: BindGroupLayoutDescriptor,
    layout_single: BindGroupLayoutDescriptor,
    layout_msaa: BindGroupLayoutDescriptor,
    composite: BindGroupLayoutDescriptor,
    sampler: Sampler,
    fallback_depth: TextureView,
    fog_slot: Buffer,
    variants: Variants<RenderPipeline, AerialAgxSpecializer>,
}

struct AerialAgxSpecializer {
    waves: BindGroupLayoutDescriptor,
    composite: BindGroupLayoutDescriptor,
    layout_single: BindGroupLayoutDescriptor,
    layout_msaa: BindGroupLayoutDescriptor,
}

#[derive(PartialEq, Eq, Hash, Clone, Copy, SpecializerKey)]
struct AerialAgxKey {
    waves: bool,
    composite_format: Option<TextureFormat>,
    multisampled: bool,
    water: bool,
}

impl Specializer<RenderPipeline> for AerialAgxSpecializer {
    type Key = AerialAgxKey;

    fn specialize(
        &self,
        key: Self::Key,
        descriptor: &mut RenderPipelineDescriptor,
    ) -> Result<Canonical<Self::Key>, BevyError> {
        descriptor.layout = vec![if key.multisampled {
            self.layout_msaa.clone()
        } else {
            self.layout_single.clone()
        }];
        if key.composite_format.is_some() && !key.water {
            descriptor.layout.push(self.composite.clone());
        }
        if key.waves {
            descriptor.layout.push(self.waves.clone());
        }
        let fragment = descriptor.fragment_mut()?;
        if key.waves {
            fragment
                .shader_defs
                .push(ShaderDefVal::Bool("SHOCKS".into(), true));
        }
        fragment.entry_point = Some(if key.water {
            "water_path".into()
        } else if key.composite_format.is_some() {
            "fragment".into()
        } else {
            "cloud_fragment".into()
        });
        fragment.set_target(
            0,
            ColorTargetState {
                format: key.composite_format.unwrap_or(TextureFormat::Rgba16Float),
                blend: key.water.then_some(BlendState {
                    color: BlendComponent {
                        src_factor: BlendFactor::Constant,
                        dst_factor: BlendFactor::OneMinusSrc,
                        operation: BlendOperation::Add,
                    },
                    alpha: BlendComponent::REPLACE,
                }),
                write_mask: if key.water {
                    ColorWrites::COLOR
                } else {
                    ColorWrites::ALL
                },
            },
        );
        if key.multisampled {
            fragment.shader_defs.push(ShaderDefVal::Bool(
                std::borrow::Cow::Borrowed("MULTISAMPLED"),
                true,
            ));
        }
        Ok(key)
    }
}

#[derive(Component)]
struct AerialAgxView {
    waves: Option<(CachedRenderPipelineId, BindGroup, u32)>,
    id: CachedRenderPipelineId,
    cloud_id: CachedRenderPipelineId,
    water_id: CachedRenderPipelineId,
    shared: BindGroup,
    clouds: TextureView,
}

#[derive(Resource, Clone)]
struct AerialAgxShader(Handle<Shader>);

pub(crate) fn install_post_plugin(_app: &mut App) {}

pub(crate) fn finish_post_plugin(app: &mut App) {
    let shader_handle = app
        .world_mut()
        .get_resource_mut::<Assets<Shader>>()
        .map(|mut shaders| {
            shaders.add(Shader::from_wesl(
                ASHFOX_AERIAL_AGX_WGSL,
                "ashfox_aerial_agx.wesl",
            ))
        });
    let Some(shader_handle) = shader_handle else {
        return;
    };
    if app.get_sub_app(RenderApp).is_none() {
        return;
    }
    if !app.is_plugin_added::<BloomPlugin>() {
        app.add_plugins(BloomPlugin);
    }
    bevy::app::Plugin::build(&ExtractComponentPlugin::<CameraMedium>::default(), app);
    bevy::app::Plugin::build(&UniformComponentPlugin::<AerialUniform>::default(), app);
    bevy::app::Plugin::build(&ExtractComponentPlugin::<SkyProbe>::default(), app);
    bevy::app::Plugin::build(&ExtractComponentPlugin::<AshfoxShockWaves>::default(), app);
    bevy::app::Plugin::build(&UniformComponentPlugin::<AshfoxShockWaves>::default(), app);
    let Some(render_app) = app.get_sub_app_mut(RenderApp) else {
        return;
    };
    render_app
        .insert_resource(AerialAgxShader(shader_handle))
        .add_systems(
            RenderStartup,
            init_aerial_agx_pipeline.after(bevy::render::init_gpu_resource::<FogMeta>),
        )
        .add_systems(
            Core3d,
            (update_sky_probe, begin_water_capture).before(Core3dSystems::MainPass),
        )
        .add_systems(
            Core3d,
            finish_water_capture
                .in_set(Core3dSystems::MainPass)
                .after(main_transmissive_pass_3d)
                .before(main_transparent_pass_3d),
        )
        .add_systems(
            Render,
            prepare_aerial_agx.in_set(RenderSystems::PrepareBindGroups),
        )
        .add_systems(
            Core3d,
            aerial_agx_pass
                .in_set(Core3dSystems::PostProcess)
                .after(bloom_pass)
                .before(tonemapping),
        );
}

fn make_layout(label: &'static str, multisampled: bool) -> BindGroupLayoutDescriptor {
    BindGroupLayoutDescriptor::new(
        label,
        &BindGroupLayoutEntries::sequential(
            ShaderStages::FRAGMENT,
            (
                uniform_buffer::<AerialUniform>(true),
                if multisampled {
                    texture_depth_2d_multisampled()
                } else {
                    texture_depth_2d()
                },
                uniform_buffer::<ViewUniform>(true),
            ),
        ),
    )
}

fn init_aerial_agx_pipeline(
    mut commands: Commands,
    render_device: Res<RenderDevice>,
    fullscreen_shader: Res<FullscreenShader>,
    aerial_shader: Res<AerialAgxShader>,
    mut fog: ResMut<FogMeta>,
    cache: Res<PipelineCache>,
) {
    let layout_single = make_layout("ashfox_aerial_agx_layout", false);
    let layout_msaa = make_layout("ashfox_aerial_agx_layout_msaa", true);
    let composite = BindGroupLayoutDescriptor::new(
        "ashfox_aerial_composite",
        &BindGroupLayoutEntries::sequential(
            ShaderStages::FRAGMENT,
            (
                texture_2d(TextureSampleType::Float { filterable: false }),
                sampler(SamplerBindingType::Filtering),
                texture_2d(TextureSampleType::Float { filterable: true }),
            ),
        ),
    );
    let sampler = render_device.create_sampler(&SamplerDescriptor {
        mag_filter: FilterMode::Linear,
        min_filter: FilterMode::Linear,
        ..Default::default()
    });
    let fallback_tex = render_device.create_texture(&TextureDescriptor {
        label: Some("ashfox_aerial_agx_fallback_depth"),
        size: Extent3d {
            width: 1,
            height: 1,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: TextureDimension::D2,
        format: TextureFormat::Depth32Float,
        usage: TextureUsages::TEXTURE_BINDING | TextureUsages::RENDER_ATTACHMENT,
        view_formats: &[],
    });
    let fallback_depth = fallback_tex.create_view(&TextureViewDescriptor::default());
    let shader_handle = aerial_shader.0.clone();
    let probe_layout = BindGroupLayoutDescriptor::new(
        "ashfox_sky_probe",
        &BindGroupLayoutEntries::with_indices(
            ShaderStages::COMPUTE,
            (
                (0, uniform_buffer::<AerialUniform>(true)),
                (2, uniform_buffer::<ViewUniform>(true)),
                (
                    3,
                    texture_storage_2d_array(
                        TextureFormat::Rgba16Float,
                        StorageTextureAccess::WriteOnly,
                    ),
                ),
            ),
        ),
    );
    let probe = cache.queue_compute_pipeline(ComputePipelineDescriptor {
        layout: vec![probe_layout.clone()],
        shader: shader_handle.clone(),
        shader_defs: vec!["SKY_PROBE".into()],
        entry_point: Some("update_sky_probe".into()),
        ..Default::default()
    });
    let desc = RenderPipelineDescriptor {
        label: Some("ashfox_aerial_agx_pipeline".into()),
        layout: vec![layout_single.clone()],
        vertex: fullscreen_shader.to_vertex_state(),
        fragment: Some(FragmentState {
            shader: shader_handle,
            targets: vec![Some(ColorTargetState {
                format: TextureFormat::Rgba16Float,
                blend: None,
                write_mask: ColorWrites::ALL,
            })],
            ..Default::default()
        }),
        ..Default::default()
    };
    let waves = BindGroupLayoutDescriptor::new(
        "ashfox_shock_waves",
        &BindGroupLayoutEntries::single(
            ShaderStages::FRAGMENT,
            uniform_buffer::<AshfoxShockWaves>(true),
        ),
    );
    fog.gpu_fogs.add_usages(BufferUsages::COPY_SRC);
    commands.insert_resource(AerialAgxPipeline {
        fog_slot: render_device.create_buffer(&BufferDescriptor {
            label: Some("ashfox_transparent_fog"),
            size: GpuFog::min_size().get(),
            usage: BufferUsages::COPY_SRC | BufferUsages::COPY_DST,
            mapped_at_creation: false,
        }),
        probe_layout,
        probe,
        waves: waves.clone(),
        layout_single: layout_single.clone(),
        layout_msaa: layout_msaa.clone(),
        composite: composite.clone(),
        sampler,
        fallback_depth,
        variants: Variants::new(
            AerialAgxSpecializer {
                waves,
                composite,
                layout_single,
                layout_msaa,
            },
            desc,
        ),
    });
}

type AerialAgxViews<'w, 's> = Query<
    'w,
    's,
    (
        Entity,
        &'static ViewTarget,
        Option<&'static Msaa>,
        Option<&'static ViewDepthStencilTexture>,
        Option<&'static AerialUniform>,
        Option<(
            &'static AshfoxShockWaves,
            &'static DynamicUniformIndex<AshfoxShockWaves>,
        )>,
    ),
    With<ExtractedCamera>,
>;

fn prepare_aerial_agx(
    mut commands: Commands,
    pipeline_cache: Res<PipelineCache>,
    mut aerial_pipeline: ResMut<AerialAgxPipeline>,
    (settings_uniforms, view_uniforms, wave_uniforms): (
        Res<ComponentUniforms<AerialUniform>>,
        Res<ViewUniforms>,
        Res<ComponentUniforms<AshfoxShockWaves>>,
    ),
    render_device: Res<RenderDevice>,
    mut textures: ResMut<TextureCache>,
    views: AerialAgxViews,
) -> Result<(), BevyError> {
    let Some(settings_binding) = settings_uniforms.uniforms().binding() else {
        return Ok(());
    };
    let Some(view_binding) = view_uniforms.uniforms.binding() else {
        return Ok(());
    };
    for (entity, view_target, msaa, visible, settings, shock) in &views {
        if settings.is_none() {
            commands.entity(entity).remove::<AerialAgxView>();
            continue;
        }
        // The opaque prepass is the bed seen by transmission. The main depth attachment
        // includes the frontmost transmissive surface, including water over sky.
        let depth = visible.map(|v| &v.attachment.texture.default_view);
        let multisampled = depth.is_some() && msaa.is_some_and(|m| m.samples() > 1);
        let mut specialize = |composite_format, waves, water| {
            aerial_pipeline.variants.specialize(
                &pipeline_cache,
                AerialAgxKey {
                    waves,
                    composite_format,
                    multisampled,
                    water,
                },
            )
        };
        let cloud_id = specialize(None, false, false)?;
        let format = Some(view_target.main_texture_format());
        let id = specialize(format, false, false)?;
        let water_id = specialize(format, false, true)?;
        let waves = if let (Some((_, idx)), Some(_), Some(binding)) =
            (shock, depth, wave_uniforms.uniforms().binding())
        {
            let variant = specialize(format, true, false)?;
            let group = render_device.create_bind_group(
                "ashfox_shock_waves",
                &pipeline_cache.get_bind_group_layout(&aerial_pipeline.waves),
                &BindGroupEntries::single(binding),
            );
            Some((variant, group, idx.index()))
        } else {
            None
        };
        let depth_view = depth.unwrap_or(&aerial_pipeline.fallback_depth);
        let layout_desc = if multisampled {
            &aerial_pipeline.layout_msaa
        } else {
            &aerial_pipeline.layout_single
        };
        let layout = pipeline_cache.get_bind_group_layout(layout_desc);
        let shared = render_device.create_bind_group(
            "ashfox_aerial_shared",
            &layout,
            &BindGroupEntries::sequential((
                settings_binding.clone(),
                depth_view,
                view_binding.clone(),
            )),
        );
        let size = view_target.main_texture().size();
        let clouds = textures.get(
            &render_device,
            TextureDescriptor {
                label: Some("ashfox_clouds"),
                size: Extent3d {
                    width: size.width.div_ceil(2),
                    height: size.height.div_ceil(2),
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: TextureDimension::D2,
                format: TextureFormat::Rgba16Float,
                usage: TextureUsages::TEXTURE_BINDING | TextureUsages::RENDER_ATTACHMENT,
                view_formats: &[],
            },
        );
        commands.entity(entity).insert(AerialAgxView {
            waves,
            id,
            cloud_id,
            water_id,
            shared,
            clouds: clouds.default_view,
        });
    }
    Ok(())
}

// Core3d records one view at a time. Save just that view's native fog uniform
// while capturing raw radiance, including host materials with fog enabled.
fn begin_water_capture(
    view: ViewQuery<(Option<&ViewFogUniformOffset>, Option<&AerialUniform>)>,
    fog: Res<FogMeta>,
    aerial: Res<AerialAgxPipeline>,
    mut ctx: RenderContext,
) {
    let (Some(slot), Some(settings)) = view.into_inner() else {
        return;
    };
    if settings.water_extinction.w == 0. {
        return;
    }
    let buffer = fog.gpu_fogs.buffer().unwrap();
    let encoder = ctx.command_encoder();
    encoder.copy_buffer_to_buffer(
        buffer,
        slot.offset.into(),
        &aerial.fog_slot,
        0,
        aerial.fog_slot.size(),
    );
    encoder.clear_buffer(buffer, slot.offset.into(), Some(aerial.fog_slot.size()));
}

type AerialPassView = (
    &'static ViewTarget,
    &'static DynamicUniformIndex<AerialUniform>,
    &'static ViewUniformOffset,
    &'static AerialAgxView,
    &'static AerialUniform,
);

type WaterPassView = (
    AerialPassView,
    Option<&'static ViewFogUniformOffset>,
    Option<&'static DistanceFog>,
);

fn finish_water_capture(
    view: ViewQuery<WaterPassView>,
    fog: Res<FogMeta>,
    aerial: Res<AerialAgxPipeline>,
    cache: Res<PipelineCache>,
    mut ctx: RenderContext,
) {
    let ((target, settings_idx, view_idx, prepared, settings), Some(slot), Some(medium)) =
        view.into_inner()
    else {
        return;
    };
    if settings.water_extinction.w == 0. {
        return;
    }
    let encoder = ctx.command_encoder();
    encoder.copy_buffer_to_buffer(
        &aerial.fog_slot,
        0,
        fog.gpu_fogs.buffer().unwrap(),
        slot.offset.into(),
        aerial.fog_slot.size(),
    );
    let Some(pipeline) = cache.get_render_pipeline(prepared.water_id) else {
        return;
    };
    let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
        label: Some("ashfox_water_camera_path"),
        color_attachments: &[Some(target.get_color_attachment())],
        ..Default::default()
    });
    pass.set_pipeline(pipeline);
    pass.set_blend_constant(medium.color.to_linear().into());
    pass.set_bind_group(
        0,
        &prepared.shared,
        &[settings_idx.index(), view_idx.offset],
    );
    pass.draw(0..3, 0..1);
}

fn aerial_agx_pass(
    view: ViewQuery<AerialPassView>,
    pipeline_cache: Res<PipelineCache>,
    device: Res<RenderDevice>,
    aerial: Res<AerialAgxPipeline>,
    mut ctx: RenderContext,
) {
    let (view_target, settings_idx, view_idx, prepared, settings) = view.into_inner();
    let Some(pipeline) = pipeline_cache.get_render_pipeline(prepared.id) else {
        return;
    };
    let Some(cloud_pipeline) = pipeline_cache.get_render_pipeline(prepared.cloud_id) else {
        return;
    };
    let wave = prepared.waves.as_ref().and_then(|(id, group, index)| {
        pipeline_cache
            .get_render_pipeline(*id)
            .map(|p| (p, group, *index))
    });
    let offsets = [settings_idx.index(), view_idx.offset];
    let mut draw = |label,
                    destination: &TextureView,
                    pipeline: &RenderPipeline,
                    composite: Option<&BindGroup>| {
        let desc = RenderPassDescriptor {
            label: Some(label),
            color_attachments: &[Some(RenderPassColorAttachment {
                view: destination,
                depth_slice: None,
                resolve_target: None,
                ops: Operations::default(),
            })],
            depth_stencil_attachment: None,
            timestamp_writes: None,
            occlusion_query_set: None,
            multiview_mask: None,
        };
        let mut pass = ctx.command_encoder().begin_render_pass(&desc);
        pass.set_pipeline(pipeline);
        pass.set_bind_group(0, &prepared.shared, &offsets);
        if let Some(group) = composite {
            pass.set_bind_group(1, group, &[]);
            if let Some((_, waves, index)) = wave {
                pass.set_bind_group(2, waves, &[index]);
            }
        }
        pass.draw(0..3, 0..1);
    };
    if settings.water_extinction.w == 0. {
        draw("ashfox_cloud_pass", &prepared.clouds, cloud_pipeline, None);
    }
    let post = view_target.post_process_write();
    let composite = device.create_bind_group(
        "ashfox_aerial_composite",
        &pipeline_cache.get_bind_group_layout(&aerial.composite),
        &BindGroupEntries::sequential((post.source, &aerial.sampler, &prepared.clouds)),
    );
    draw(
        "ashfox_aerial_agx_pass",
        post.destination,
        wave.map_or(pipeline, |(p, _, _)| p),
        Some(&composite),
    );
}

fn update_sky_probe(
    view: ViewQuery<(
        &SkyProbe,
        &DynamicUniformIndex<AerialUniform>,
        &ViewUniformOffset,
    )>,
    sky: Res<ComponentUniforms<AerialUniform>>,
    views: Res<ViewUniforms>,
    images: Res<RenderAssets<GpuImage>>,
    cache: Res<PipelineCache>,
    aerial: Res<AerialAgxPipeline>,
    mut ctx: RenderContext,
) {
    let (probe, index, offset) = view.into_inner();
    let (Some(image), Some(pipeline), Some(settings), Some(camera)) = (
        images.get(&probe.0),
        cache.get_compute_pipeline(aerial.probe),
        sky.uniforms().binding(),
        views.uniforms.binding(),
    ) else {
        return;
    };
    let texture = image.texture.create_view(&TextureViewDescriptor {
        dimension: Some(TextureViewDimension::D2Array),
        mip_level_count: Some(1),
        ..Default::default()
    });
    let group = ctx.render_device().create_bind_group(
        "ashfox_sky_probe",
        &cache.get_bind_group_layout(&aerial.probe_layout),
        &BindGroupEntries::with_indices(((0, settings), (2, camera), (3, &texture))),
    );
    let mut pass = ctx
        .command_encoder()
        .begin_compute_pass(&ComputePassDescriptor {
            label: Some("ashfox_sky_probe"),
            ..Default::default()
        });
    pass.set_pipeline(pipeline);
    pass.set_bind_group(0, &group, &[index.index(), offset.offset]);
    let side = image.texture_descriptor.size.width.div_ceil(8);
    pass.dispatch_workgroups(side, side, 6);
}
