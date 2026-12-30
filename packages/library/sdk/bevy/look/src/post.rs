//! Current-frame cloud transport and full-resolution aerial fog with AgX.

use crate::atmosphere::SKY_TABLE_TEXELS;
use crate::interiors::MeteredRoom;
use bevy::anti_alias::taa::TemporalAntiAliasing;
use bevy::app::{App, Last};
use bevy::asset::{Assets, Handle};
use bevy::camera::Camera;
use bevy::camera::Exposure;
use bevy::core_pipeline::FullscreenShader;
use bevy::core_pipeline::core_3d::main_transparent_pass_3d;
use bevy::core_pipeline::prepass::PreviousViewData;
use bevy::core_pipeline::schedule::{Core3d, Core3dSystems};
use bevy::core_pipeline::tonemapping::tonemapping;
use bevy::ecs::change_detection::{DetectChanges, Ref};
use bevy::ecs::component::Component;
use bevy::ecs::entity::Entity;
use bevy::ecs::error::BevyError;
use bevy::ecs::query::With;
use bevy::ecs::resource::Resource;
use bevy::ecs::schedule::IntoScheduleConfigs;
use bevy::ecs::system::{Commands, Query, Res, ResMut};
use bevy::image::Image;
use bevy::math::URect;
use bevy::math::{Vec3, Vec4};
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
    AsBindGroup, AsBindGroupError, BindGroup, BindGroupBuilder, BindGroupEntries, BindGroupLayout,
    BindGroupLayoutDescriptor, BindGroupLayoutEntries, BindGroupLayoutEntry,
    CachedRenderPipelineId, Canonical, ColorTargetState, ColorWrites, DynamicUniformBuffer,
    Extent3d, FilterMode, FragmentState, Operations, PipelineCache, RenderPassColorAttachment,
    RenderPassDescriptor, RenderPipeline, RenderPipelineDescriptor, Sampler, SamplerBindingType,
    SamplerDescriptor, ShaderStages, ShaderType, Specializer, SpecializerKey, TextureDescriptor,
    TextureDimension, TextureFormat, TextureSampleType, TextureUsages, TextureView,
    TextureViewDescriptor, UnpreparedBindingResource, Variants,
};
use bevy::render::render_resource::{
    BlendComponent, BlendFactor, BlendOperation, BlendState, Buffer, BufferDescriptor, BufferUsages,
};
use bevy::render::render_resource::{
    CachedComputePipelineId, ComputePassDescriptor, ComputePipelineDescriptor,
    StorageTextureAccess, TextureViewDimension, binding_types::texture_storage_2d_array,
};
use bevy::render::renderer::{RenderContext, RenderDevice, ViewQuery};
use bevy::render::texture::{FallbackImageZero, GpuImage, TextureCache};
use bevy::render::view::ViewDepthStencilTexture;
use bevy::render::view::{Msaa, ViewTarget, ViewUniform, ViewUniformOffset, ViewUniforms};
use bevy::render::{Render, RenderApp, RenderStartup, RenderSystems};
use bevy::shader::{Shader, ShaderDefVal};
use bevy::transform::components::GlobalTransform;

/// Combined canonical WGSL source (`agx.wgsl` + `atmosphere.wgsl` + height-dependent aerial fog wrapper).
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
#[require(CameraMedium, CameraHistory, MeteredRoom)]
pub struct AshfoxAerialAgxSettings {
    /// `xyz` = fog linear RGB, `w` = fog enabled (`1.0` or `0.0`).
    pub fog_color: Vec4,
    /// `x` = density (`m^-1`), `y` = height falloff (`m^-1`), `z` = mist altitude (`m`), `w` = mist density (`m^-1`).
    pub fog_params: Vec4,
    /// `x` = ref_y (`m`), `y` = clear_air_m, `z` = exposure_mul (`1.0`), `w` = has_depth (`1.0` or `0.0`).
    pub view_params: Vec4,
    /// Radii and sun angles, Rayleigh, Mie and ozone.
    pub planet: [Vec4; 4],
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
            view_params: Vec4::new(0.0, crate::stock::CLEAR_AIR_M, 1.0, 0.0),
            planet: [Vec4::ZERO; 4],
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
    pub(crate) albedo: Vec3,
    pub(crate) sky: f32,
    pub(crate) emission: Vec3,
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
        let scatter = (medium.emission
            + medium.albedo * (sky.sky_mean.truncate() * medium.sky + sun))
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
    air: BindGroupLayoutDescriptor,
    composite: BindGroupLayoutDescriptor,
    sampler: Sampler,
    fallback_depth: TextureView,
    fog_slot: Buffer,
    variants: Variants<RenderPipeline, AerialAgxSpecializer>,
}

struct AerialAgxSpecializer {
    waves: BindGroupLayoutDescriptor,
    air: BindGroupLayoutDescriptor,
    composite: BindGroupLayoutDescriptor,
    layout_single: BindGroupLayoutDescriptor,
    layout_msaa: BindGroupLayoutDescriptor,
}

#[derive(PartialEq, Eq, Hash, Clone, Copy)]
enum Pass {
    Cloud,
    Water,
    Air,
    Display,
}

#[derive(PartialEq, Eq, Hash, Clone, Copy, SpecializerKey)]
struct AerialAgxKey {
    waves: bool,
    format: TextureFormat,
    samples: u32,
    pass: Pass,
}

impl Specializer<RenderPipeline> for AerialAgxSpecializer {
    type Key = AerialAgxKey;

    fn specialize(
        &self,
        key: Self::Key,
        descriptor: &mut RenderPipelineDescriptor,
    ) -> Result<Canonical<Self::Key>, BevyError> {
        descriptor.layout = vec![if key.samples > 1 {
            self.layout_msaa.clone()
        } else {
            self.layout_single.clone()
        }];
        if key.pass == Pass::Air {
            descriptor.layout.push(self.air.clone());
        } else if key.pass == Pass::Display {
            descriptor.layout.push(self.composite.clone());
        }
        if key.waves {
            descriptor.layout.push(self.waves.clone());
        }
        if matches!(key.pass, Pass::Air | Pass::Water) {
            descriptor.multisample.count = key.samples;
        }
        let fragment = descriptor.fragment_mut()?;
        if key.waves {
            fragment
                .shader_defs
                .push(ShaderDefVal::Bool("SHOCKS".into(), true));
        }
        let (entry, blend) = match key.pass {
            Pass::Cloud => ("cloud_fragment", None),
            Pass::Display => ("fragment", None),
            Pass::Air => {
                fragment.shader_defs.push("AIR".into());
                ("air_path", Some(BlendState::ALPHA_BLENDING))
            }
            Pass::Water => (
                "water_path",
                Some(BlendState {
                    color: BlendComponent {
                        src_factor: BlendFactor::Constant,
                        dst_factor: BlendFactor::OneMinusSrc,
                        operation: BlendOperation::Add,
                    },
                    alpha: BlendComponent::REPLACE,
                }),
            ),
        };
        fragment.entry_point = Some(entry.into());
        fragment.set_target(
            0,
            ColorTargetState {
                format: key.format,
                blend,
                write_mask: if blend.is_some() {
                    ColorWrites::COLOR
                } else {
                    ColorWrites::ALL
                },
            },
        );
        if key.samples > 1 {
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
    offset: u32,
    waves: Option<(CachedRenderPipelineId, BindGroup, u32)>,
    id: CachedRenderPipelineId,
    medium_id: CachedRenderPipelineId,
    shared: BindGroup,
    clouds: Option<(CachedRenderPipelineId, TextureView)>,
}

#[derive(Resource, Clone)]
struct AerialAgxShader(Handle<Shader>);

#[derive(Component, Default)]
struct CameraHistory {
    viewport: Option<URect>,
    underwater: bool,
}

type HistoryCamera = (
    Ref<'static, crate::render::AshfoxLookCamera>,
    &'static Camera,
    &'static GlobalTransform,
    &'static CameraMedium,
    Ref<'static, MeteredRoom>,
    &'static mut CameraHistory,
    Option<&'static mut PreviousViewData>,
    Option<&'static mut TemporalAntiAliasing>,
);

// Bevy snapshots view matrices in PreUpdate. A cut must use the final global
// transform and projection, after parenting, viewport changes and water probes.
fn reset_camera_history(mut cameras: Query<HistoryCamera>) {
    for (look, camera, pose, medium, room, mut history, previous, taa) in &mut cameras {
        let viewport = camera.physical_viewport_rect();
        let underwater = medium.extinction.w != 0.;
        if !look.is_changed()
            && !room.is_changed()
            && history.viewport == viewport
            && history.underwater == underwater
        {
            continue;
        }
        *history = CameraHistory {
            viewport,
            underwater,
        };
        if let Some(mut taa) = taa {
            taa.reset = true;
        }
        if let Some(mut previous) = previous {
            let world_from_view = pose.to_matrix();
            let view_from_world = world_from_view.inverse();
            let clip_from_view = camera.clip_from_view();
            let view_from_clip = clip_from_view.inverse();
            let clip_from_world = clip_from_view * view_from_world;
            *previous = PreviousViewData {
                view_from_world,
                clip_from_view,
                view_from_clip,
                clip_from_world,
                unjittered_clip_from_world: clip_from_world,
                world_from_clip: world_from_view * view_from_clip,
            };
        }
    }
}

pub(crate) fn install_post_plugin(app: &mut App) {
    app.add_systems(Last, reset_camera_history);
}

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
            (bind_camera_air, update_sky_probe, begin_water_capture)
                .chain()
                .before(Core3dSystems::MainPass),
        )
        .add_systems(
            Core3d,
            (finish_water_capture, air_pass)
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
                uniform_buffer::<AerialUniform>(false),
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
    let air = BindGroupLayoutDescriptor::new(
        "ashfox_air",
        &BindGroupLayoutEntries::sequential(
            ShaderStages::FRAGMENT,
            (
                sampler(SamplerBindingType::Filtering),
                texture_2d(TextureSampleType::Float { filterable: true }),
            ),
        ),
    );
    let composite = BindGroupLayoutDescriptor::new(
        "ashfox_display",
        &BindGroupLayoutEntries::single(
            ShaderStages::FRAGMENT,
            texture_2d(TextureSampleType::Float { filterable: false }),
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
                (0, uniform_buffer::<AerialUniform>(false)),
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
    let mut staging = DynamicUniformBuffer::default();
    staging.add_usages(BufferUsages::COPY_SRC);
    commands.insert_resource(AirStaging(staging));
    commands.insert_resource(AirUniform(render_device.create_buffer(&BufferDescriptor {
        label: Some("ashfox_camera_air"),
        size: AerialUniform::min_size().get(),
        usage: BufferUsages::COPY_DST | BufferUsages::UNIFORM,
        mapped_at_creation: false,
    })));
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
        air: air.clone(),
        composite: composite.clone(),
        sampler,
        fallback_depth,
        variants: Variants::new(
            AerialAgxSpecializer {
                waves,
                air,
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
    (pipeline_cache, mut aerial_pipeline): (Res<PipelineCache>, ResMut<AerialAgxPipeline>),
    (mut stage, air): (ResMut<AirStaging>, Res<AirUniform>),
    (view_uniforms, wave_uniforms): (Res<ViewUniforms>, Res<ComponentUniforms<AshfoxShockWaves>>),
    (render_device, queue): (Res<RenderDevice>, Res<bevy::render::renderer::RenderQueue>),
    mut textures: ResMut<TextureCache>,
    views: AerialAgxViews,
) -> Result<(), BevyError> {
    stage.0.clear();
    let Some(view_binding) = view_uniforms.uniforms.binding() else {
        return Ok(());
    };
    for (entity, view_target, msaa, visible, settings, shock) in &views {
        let Some(settings) = settings else {
            commands.entity(entity).remove::<AerialAgxView>();
            continue;
        };
        // The opaque prepass is the bed seen by transmission. The main depth attachment
        // includes the frontmost transmissive surface, including water over sky.
        let depth = visible.map(|v| &v.attachment.texture.default_view);
        let samples = if depth.is_some() {
            msaa.map_or(1, Msaa::samples)
        } else {
            1
        };
        let mut specialize = |format, waves, pass| {
            aerial_pipeline.variants.specialize(
                &pipeline_cache,
                AerialAgxKey {
                    waves,
                    format,
                    samples,
                    pass,
                },
            )
        };
        let sky = &settings.sky;
        let clouds = if depth.is_some()
            && settings.water_extinction.w == 0.
            && sky.view_params.w > 0.5
            && sky.sky_extra.y > 0.5
            && sky.sky_haze.w > 0.
            && (sky.sky_mean.w > 0. || sky.sky_zenith.w > 0.)
        {
            let id = specialize(TextureFormat::Rgba16Float, false, Pass::Cloud)?;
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
            Some((id, clouds.default_view))
        } else {
            None
        };
        let format = view_target.main_texture_format();
        let id = specialize(format, false, Pass::Display)?;
        let medium_id = specialize(
            format,
            false,
            if settings.water_extinction.w == 0. {
                Pass::Air
            } else {
                Pass::Water
            },
        )?;
        let waves = if let (Some((_, idx)), Some(_), Some(binding)) =
            (shock, depth, wave_uniforms.uniforms().binding())
        {
            let variant = specialize(format, true, Pass::Display)?;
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
        let layout_desc = if samples > 1 {
            &aerial_pipeline.layout_msaa
        } else {
            &aerial_pipeline.layout_single
        };
        let layout = pipeline_cache.get_bind_group_layout(layout_desc);
        let shared = render_device.create_bind_group(
            "ashfox_aerial_shared",
            &layout,
            &BindGroupEntries::sequential((
                air.0.as_entire_binding(),
                depth_view,
                view_binding.clone(),
            )),
        );
        commands.entity(entity).insert(AerialAgxView {
            offset: stage.0.push(settings),
            waves,
            id,
            medium_id,
            shared,
            clouds,
        });
    }
    stage.0.write_buffer(&render_device, &queue);
    Ok(())
}

#[derive(Resource)]
struct AirStaging(DynamicUniformBuffer<AerialUniform>);

/// A single camera uniform shared by the sky, opaque and transparent passes.
#[derive(Resource)]
pub struct AirUniform(Buffer);

// Core3d records a whole view at a time. The material bind groups stay stable
// across cameras and frames. Clear the slot for cameras without a look.
fn bind_camera_air(
    view: ViewQuery<Option<&AerialAgxView>>,
    stage: Res<AirStaging>,
    air: Res<AirUniform>,
    mut ctx: RenderContext,
) {
    let encoder = ctx.command_encoder();
    if let Some(view) = view.into_inner() {
        encoder.copy_buffer_to_buffer(
            stage.0.buffer().unwrap(),
            view.offset.into(),
            &air.0,
            0,
            air.0.size(),
        );
    } else {
        encoder.clear_buffer(&air.0, 0, None);
    }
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
    let ((target, view_idx, prepared, settings), Some(slot), Some(medium)) = view.into_inner()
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
    let Some(pipeline) = cache.get_render_pipeline(prepared.medium_id) else {
        return;
    };
    let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
        label: Some("ashfox_water_camera_path"),
        color_attachments: &[Some(target.get_color_attachment())],
        ..Default::default()
    });
    pass.set_pipeline(pipeline);
    pass.set_blend_constant(medium.color.to_linear().into());
    pass.set_bind_group(0, &prepared.shared, &[view_idx.offset]);
    pass.draw(0..3, 0..1);
}

fn air_pass(
    zero: Res<FallbackImageZero>,
    view: ViewQuery<AerialPassView>,
    aerial: Res<AerialAgxPipeline>,
    cache: Res<PipelineCache>,
    mut ctx: RenderContext,
) {
    let (target, view_idx, prepared, settings) = view.into_inner();
    if settings.water_extinction.w != 0. || settings.sky.view_params.w <= 0. {
        return;
    }
    let Some(air) = cache.get_render_pipeline(prepared.medium_id) else {
        return;
    };
    let offsets = [view_idx.offset];
    let texture = if let Some((id, texture)) = &prepared.clouds {
        let Some(cloud) = cache.get_render_pipeline(*id) else {
            return;
        };
        let mut pass = ctx
            .command_encoder()
            .begin_render_pass(&RenderPassDescriptor {
                label: Some("ashfox_cloud_pass"),
                color_attachments: &[Some(RenderPassColorAttachment {
                    view: texture,
                    depth_slice: None,
                    resolve_target: None,
                    ops: Operations::default(),
                })],
                ..Default::default()
            });
        pass.set_pipeline(cloud);
        pass.set_bind_group(0, &prepared.shared, &offsets);
        pass.draw(0..3, 0..1);
        texture
    } else {
        &zero.texture_view
    };
    let clouds = ctx.render_device().create_bind_group(
        "ashfox_air",
        &cache.get_bind_group_layout(&aerial.air),
        &BindGroupEntries::sequential((&aerial.sampler, texture)),
    );
    let mut pass = ctx
        .command_encoder()
        .begin_render_pass(&RenderPassDescriptor {
            label: Some("ashfox_air"),
            color_attachments: &[Some(target.get_color_attachment())],
            ..Default::default()
        });
    pass.set_pipeline(air);
    pass.set_bind_group(0, &prepared.shared, &offsets);
    pass.set_bind_group(1, &clouds, &[]);
    pass.draw(0..3, 0..1);
}

fn aerial_agx_pass(
    view: ViewQuery<AerialPassView>,
    pipeline_cache: Res<PipelineCache>,
    device: Res<RenderDevice>,
    aerial: Res<AerialAgxPipeline>,
    mut ctx: RenderContext,
) {
    let (view_target, view_idx, prepared, _) = view.into_inner();
    let Some(pipeline) = pipeline_cache.get_render_pipeline(prepared.id) else {
        return;
    };

    let wave = prepared.waves.as_ref().and_then(|(id, group, index)| {
        pipeline_cache
            .get_render_pipeline(*id)
            .map(|p| (p, group, *index))
    });
    let post = view_target.post_process_write();
    let composite = device.create_bind_group(
        "ashfox_display",
        &pipeline_cache.get_bind_group_layout(&aerial.composite),
        &BindGroupEntries::single(post.source),
    );
    let mut pass = ctx
        .command_encoder()
        .begin_render_pass(&RenderPassDescriptor {
            label: Some("ashfox_display"),
            color_attachments: &[Some(RenderPassColorAttachment {
                view: post.destination,
                depth_slice: None,
                resolve_target: None,
                ops: Operations::default(),
            })],
            ..Default::default()
        });
    pass.set_pipeline(wave.map_or(pipeline, |(p, _, _)| p));
    pass.set_bind_group(0, &prepared.shared, &[view_idx.offset]);
    pass.set_bind_group(1, &composite, &[]);
    if let Some((_, waves, index)) = wave {
        pass.set_bind_group(2, waves, &[index]);
    }
    pass.draw(0..3, 0..1);
}

fn update_sky_probe(
    view: ViewQuery<(&SkyProbe, &ViewUniformOffset)>,
    sky: Res<AirUniform>,
    views: Res<ViewUniforms>,
    images: Res<RenderAssets<GpuImage>>,
    cache: Res<PipelineCache>,
    aerial: Res<AerialAgxPipeline>,
    mut ctx: RenderContext,
) {
    let (probe, offset) = view.into_inner();
    let (Some(image), Some(pipeline), Some(camera)) = (
        images.get(&probe.0),
        cache.get_compute_pipeline(aerial.probe),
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
        &BindGroupEntries::with_indices((
            (0, sky.0.as_entire_binding()),
            (2, camera),
            (3, &texture),
        )),
    );
    let mut pass = ctx
        .command_encoder()
        .begin_compute_pass(&ComputePassDescriptor {
            label: Some("ashfox_sky_probe"),
            ..Default::default()
        });
    pass.set_pipeline(pipeline);
    pass.set_bind_group(0, &group, &[offset.offset]);
    let side = image.texture_descriptor.size.width.div_ceil(8);
    pass.dispatch_workgroups(side, side, 6);
}

/// Adds the shared camera uniform to a Bevy material. Standard surfaces use
/// the native PBR lighting functions, custom shaders provide their own entry.
#[derive(bevy::asset::Asset, bevy::reflect::TypePath, Clone, Copy, Debug, Default)]
pub struct Air<const STANDARD: bool>;

impl<const STANDARD: bool> AsBindGroup for Air<STANDARD> {
    type Param = Res<'static, AirUniform>;
    type Data = ();
    fn label() -> &'static str {
        "ashfox_air"
    }
    fn bind_group_data(&self) {}
    fn build_bind_group(
        &self,
        _: &BindGroupLayout,
        _: &RenderDevice,
        air: &mut bevy::ecs::system::SystemParamItem<'_, '_, Self::Param>,
        _: bool,
        out: &mut BindGroupBuilder,
    ) -> Result<(), AsBindGroupError> {
        out.push((101, UnpreparedBindingResource::Buffer(air.0.clone())));
        Ok(())
    }
    fn bind_group_layout_entries(_: &RenderDevice, _: bool) -> Vec<BindGroupLayoutEntry> {
        BindGroupLayoutEntries::with_indices(
            ShaderStages::FRAGMENT,
            ((101, uniform_buffer::<AerialUniform>(false)),),
        )
        .to_vec()
    }
}
impl<const STANDARD: bool> bevy::pbr::MaterialExtension for Air<STANDARD> {
    fn enable_shadows() -> bool {
        STANDARD
    }
    fn enable_prepass() -> bool {
        STANDARD
    }

    fn fragment_shader() -> bevy::shader::ShaderRef {
        if STANDARD {
            AIR_SHADER.clone().into()
        } else {
            bevy::shader::ShaderRef::Default
        }
    }
}

/// Standard lighting with per-fragment height fog for blended SDK surfaces.
pub type AshfoxAirMaterial = bevy::pbr::ExtendedMaterial<bevy::pbr::StandardMaterial, Air<true>>;
pub(crate) const AIR_SHADER: Handle<Shader> =
    bevy::asset::uuid_handle!("46b675ee-e720-439d-9e85-7e7313d62da8");

/// Attach the identical camera atmosphere to a transparent material shader.
pub fn air_shader(source: &str, path: &str) -> Shader {
    let mut shader = Shader::from_wesl(format!("{source}\n{ASHFOX_AERIAL_AGX_WGSL}"), path);
    shader.shader_defs.push("ASHFOX_TRANSPARENT".into());
    shader
}

pub(crate) fn standard_shader() -> Shader {
    air_shader(
        r#"
import bevy_pbr::render::{
    forward_io::{VertexOutput,FragmentOutput}, mesh_view_bindings::view,
    pbr_fragment::pbr_input_from_standard_material,
    pbr_functions::{apply_pbr_lighting, main_pass_post_lighting_processing},
    pbr_types::{STANDARD_MATERIAL_FLAGS_UNLIT_BIT,STANDARD_MATERIAL_FLAGS_ALPHA_MODE_RESERVED_BITS,STANDARD_MATERIAL_FLAGS_ALPHA_MODE_ADD,STANDARD_MATERIAL_FLAGS_ALPHA_MODE_PREMULTIPLIED},
};
@fragment
fn fragment(in:VertexOutput, @builtin(front_facing) front:bool)->FragmentOutput {
    let pbr = pbr_input_from_standard_material(in, front);
    var color = pbr.material.base_color;
    if (pbr.material.flags & STANDARD_MATERIAL_FLAGS_UNLIT_BIT) == 0u {
        color = apply_pbr_lighting(pbr);
    }
    let mode = pbr.material.flags & STANDARD_MATERIAL_FLAGS_ALPHA_MODE_RESERVED_BITS;
    let weight = select(1.0, color.a, mode == STANDARD_MATERIAL_FLAGS_ALPHA_MODE_PREMULTIPLIED);
    let scatter = select(weight, 0.0, mode == STANDARD_MATERIAL_FLAGS_ALPHA_MODE_ADD);
    var out:FragmentOutput;
    out.color = main_pass_post_lighting_processing(pbr, ashfox_air(color, in.world_position.xyz, scatter));
    return out;
}
"#,
        "ashfox_air.wesl",
    )
}
