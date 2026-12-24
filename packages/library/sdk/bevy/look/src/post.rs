//! Single canonical fullscreen post-process pass for Bevy 0.20.1 (`render` feature):
//! applies the shared 40 m clear-air height-dependent aerial fog followed by `agx.wgsl`.

use crate::AERIAL_CLEAR_AIR_M;
use crate::atmosphere::SKY_TABLE_TEXELS;
use crate::clouds::{CloudField, bake_cloud_field};
use bevy::app::App;
use bevy::asset::{Assets, Handle};
use bevy::core_pipeline::FullscreenShader;
use bevy::core_pipeline::prepass::ViewPrepassTextures;
use bevy::core_pipeline::schedule::{Core3d, Core3dSystems};
use bevy::core_pipeline::tonemapping::tonemapping;
use bevy::ecs::component::Component;
use bevy::ecs::entity::Entity;
use bevy::ecs::error::BevyError;
use bevy::ecs::query::With;
use bevy::ecs::resource::Resource;
use bevy::ecs::schedule::IntoScheduleConfigs;
use bevy::ecs::system::{Commands, Query, Res, ResMut};
use bevy::math::Vec4;
use bevy::post_process::bloom::{BloomPlugin, bloom as bloom_pass};
use bevy::render::camera::ExtractedCamera;
use bevy::render::extract_component::{
    ComponentUniforms, DynamicUniformIndex, ExtractComponent, ExtractComponentPlugin,
    UniformComponentPlugin,
};
use bevy::render::render_resource::binding_types::{
    sampler, texture_2d, texture_depth_2d, texture_depth_2d_multisampled, uniform_buffer,
};
use bevy::render::render_resource::{
    BindGroupEntries, BindGroupLayoutDescriptor, BindGroupLayoutEntries, CachedRenderPipelineId,
    Canonical, ColorTargetState, ColorWrites, Extent3d, FragmentState, Operations, PipelineCache,
    RenderPassColorAttachment, RenderPassDescriptor, RenderPipeline, RenderPipelineDescriptor,
    Sampler, SamplerBindingType, SamplerDescriptor, ShaderStages, ShaderType, Specializer,
    SpecializerKey, TextureDescriptor, TextureDimension, TextureFormat, TextureSampleType,
    TextureUsages, TextureView, TextureViewDescriptor, Variants,
};
use bevy::render::renderer::{RenderContext, RenderDevice, ViewQuery};
use bevy::render::view::{
    ExtractedView, Msaa, PostProcessBindGroupCache, PostProcessBindGroupCacheBuilder, ViewTarget,
    ViewUniform, ViewUniformOffset, ViewUniforms,
};
use bevy::render::{Render, RenderApp, RenderStartup, RenderSystems};
use bevy::shader::{Shader, ShaderDefVal};

/// Combined canonical WGSL source (`agx.wgsl`, `atmosphere.wgsl`, `cloud_field.wgsl`, the 40 m
/// aerial fog wrapper and Bevy's side of the cloud field, `clouds.wgsl`).
pub const ASHFOX_AERIAL_AGX_WGSL: &str = concat!(
    include_str!("agx.wgsl"),
    "\n",
    include_str!("atmosphere.wgsl"),
    "\n",
    include_str!("cloud_field.wgsl"),
    "\n",
    include_str!("aerial_agx.wgsl"),
    "\n",
    include_str!("clouds.wgsl")
);

/// Per-camera uniform parameters for [`AshfoxAerialAgxPass`].
#[derive(Component, ExtractComponent, Clone, Copy, Debug, PartialEq, ShaderType)]
#[extract_app(RenderApp)]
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
    /// `xyz` = zenith tint linear, `w` = `rain_haze`.
    pub sky_zenith: Vec4,
    /// `xyz` = horizon tint linear, `w` = `cloud_coverage`.
    pub sky_horizon: Vec4,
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
            sky_sun_color: Vec4::new(1.0, 1.0, 1.0, 0.04),
            sky_zenith: Vec4::ZERO,
            sky_horizon: Vec4::ZERO,
            sky_haze: Vec4::ZERO,
            sky_ground: Vec4::ZERO,
            sky_extra: Vec4::ZERO,
            grade_params: Vec4::new(1.0, 0.0, 0.0, 1.0),
            sky_table: [Vec4::ZERO; SKY_TABLE_TEXELS],
        }
    }
}

#[derive(Resource)]
struct AerialAgxPipeline {
    layout_single: BindGroupLayoutDescriptor,
    layout_msaa: BindGroupLayoutDescriptor,
    sampler: Sampler,
    fallback_depth: TextureView,
    variants: Variants<RenderPipeline, AerialAgxSpecializer>,
}

struct AerialAgxSpecializer {
    layout_single: BindGroupLayoutDescriptor,
    layout_msaa: BindGroupLayoutDescriptor,
}

#[derive(PartialEq, Eq, Hash, Clone, Copy, SpecializerKey)]
struct AerialAgxKey {
    target_format: TextureFormat,
    multisampled: bool,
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
        let fragment = descriptor.fragment_mut()?;
        fragment.set_target(
            0,
            ColorTargetState {
                format: key.target_format,
                blend: None,
                write_mask: ColorWrites::ALL,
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
struct AerialAgxPipelineId {
    id: CachedRenderPipelineId,
    multisampled: bool,
}

#[derive(Component)]
struct AerialAgxBindGroup {
    cache: PostProcessBindGroupCache,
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
    if !app.is_plugin_added::<ExtractComponentPlugin<AshfoxAerialAgxSettings>>() {
        bevy::app::Plugin::build(
            &ExtractComponentPlugin::<AshfoxAerialAgxSettings>::default(),
            app,
        );
    }
    if !app.is_plugin_added::<UniformComponentPlugin<AshfoxAerialAgxSettings>>() {
        bevy::app::Plugin::build(
            &UniformComponentPlugin::<AshfoxAerialAgxSettings>::default(),
            app,
        );
    }
    let Some(render_app) = app.get_sub_app_mut(RenderApp) else {
        return;
    };
    render_app
        .insert_resource(AerialAgxShader(shader_handle))
        .add_systems(RenderStartup, init_aerial_agx_pipeline)
        .add_systems(
            Render,
            (
                prepare_aerial_agx_pipelines.in_set(RenderSystems::Prepare),
                prepare_aerial_agx_bind_groups.in_set(RenderSystems::PrepareBindGroups),
            ),
        )
        .add_systems(
            Core3d,
            (bake_cloud_field, aerial_agx_pass)
                .chain()
                .in_set(Core3dSystems::PostProcess)
                .after(bloom_pass)
                .before(tonemapping),
        );
}

fn make_layout(label: &'static str, multisampled: bool) -> BindGroupLayoutDescriptor {
    let pass = BindGroupLayoutEntries::sequential(
        ShaderStages::FRAGMENT,
        (
            texture_2d(TextureSampleType::Float { filterable: true }),
            sampler(SamplerBindingType::Filtering),
            uniform_buffer::<AshfoxAerialAgxSettings>(true),
            if multisampled {
                texture_depth_2d_multisampled()
            } else {
                texture_depth_2d()
            },
            uniform_buffer::<ViewUniform>(true),
        ),
    );
    let mut entries = pass.to_vec();
    entries.extend(CloudField::layout_entries());
    BindGroupLayoutDescriptor::new(label, &entries)
}

fn init_aerial_agx_pipeline(
    mut commands: Commands,
    render_device: Res<RenderDevice>,
    fullscreen_shader: Res<FullscreenShader>,
    aerial_shader: Res<AerialAgxShader>,
    pipeline_cache: Res<PipelineCache>,
) {
    let layout_single = make_layout("ashfox_aerial_agx_layout", false);
    let layout_msaa = make_layout("ashfox_aerial_agx_layout_msaa", true);
    let sampler = render_device.create_sampler(&SamplerDescriptor::default());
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
    commands.insert_resource(CloudField::new(
        &aerial_shader.0,
        &render_device,
        &pipeline_cache,
    ));
    commands.insert_resource(AerialAgxPipeline {
        layout_single: layout_single.clone(),
        layout_msaa: layout_msaa.clone(),
        sampler,
        fallback_depth,
        variants: Variants::new(
            AerialAgxSpecializer {
                layout_single,
                layout_msaa,
            },
            desc,
        ),
    });
}

type AerialAgxPipelineQuery<'w, 's> = Query<
    'w,
    's,
    (
        Entity,
        &'static ExtractedView,
        Option<&'static Msaa>,
        Option<&'static AshfoxAerialAgxSettings>,
    ),
    With<ExtractedCamera>,
>;

fn prepare_aerial_agx_pipelines(
    mut commands: Commands,
    pipeline_cache: Res<PipelineCache>,
    pipeline: Option<ResMut<AerialAgxPipeline>>,
    views: AerialAgxPipelineQuery,
) -> Result<(), BevyError> {
    let Some(mut pipeline) = pipeline else {
        return Ok(());
    };
    for (entity, view, msaa, settings) in &views {
        if settings.is_none() {
            commands.entity(entity).remove::<AerialAgxPipelineId>();
            continue;
        }
        let multisampled = msaa.is_some_and(|m| m.samples() > 1);
        let key = AerialAgxKey {
            target_format: view.target_format,
            multisampled,
        };
        let id = pipeline.variants.specialize(&pipeline_cache, key)?;
        commands
            .entity(entity)
            .insert(AerialAgxPipelineId { id, multisampled });
    }
    Ok(())
}

type AerialAgxBindGroupQuery<'w, 's> = Query<
    'w,
    's,
    (
        Entity,
        &'static ViewTarget,
        Option<&'static ViewPrepassTextures>,
        Option<&'static AerialAgxPipelineId>,
        Option<&'static mut AerialAgxBindGroup>,
        Option<&'static AshfoxAerialAgxSettings>,
    ),
>;

fn prepare_aerial_agx_bind_groups(
    mut commands: Commands,
    pipeline_cache: Res<PipelineCache>,
    aerial_pipeline: Option<Res<AerialAgxPipeline>>,
    (settings_uniforms, view_uniforms): (
        Res<ComponentUniforms<AshfoxAerialAgxSettings>>,
        Res<ViewUniforms>,
    ),
    render_device: Res<RenderDevice>,
    field: Option<Res<CloudField>>,
    mut views: AerialAgxBindGroupQuery,
) {
    let (Some(aerial_pipeline), Some(field)) = (aerial_pipeline, field) else {
        return;
    };
    let Some(settings_binding) = settings_uniforms.uniforms().binding() else {
        return;
    };
    let Some(view_binding) = view_uniforms.uniforms.binding() else {
        return;
    };
    for (entity, view_target, prepass, pipe_id, mut maybe_bg, settings) in &mut views {
        let Some(pipe_id) = pipe_id.filter(|_| settings.is_some()) else {
            commands.entity(entity).remove::<AerialAgxBindGroup>();
            continue;
        };
        let depth_view = prepass
            .and_then(ViewPrepassTextures::depth_only_view)
            .unwrap_or(&aerial_pipeline.fallback_depth);
        let layout_desc = if pipe_id.multisampled {
            &aerial_pipeline.layout_msaa
        } else {
            &aerial_pipeline.layout_single
        };
        let layout = pipeline_cache.get_bind_group_layout(layout_desc);
        let builder = PostProcessBindGroupCacheBuilder::new(|texture: &TextureView| {
            let pass = BindGroupEntries::sequential((
                texture,
                &aerial_pipeline.sampler,
                settings_binding.clone(),
                depth_view,
                view_binding.clone(),
            ));
            let mut entries = pass.to_vec();
            entries.extend(field.entries());
            (
                texture.id(),
                render_device.create_bind_group("ashfox_aerial_agx_bind_group", &layout, &entries),
            )
        });
        if let Some(bg) = &mut maybe_bg {
            // Rebuild when prepass depth rotates or view target swaps.
            bg.cache.update(view_target, builder);
        } else {
            commands.entity(entity).insert(AerialAgxBindGroup {
                cache: builder.generate_bind_groups(view_target),
            });
        }
    }
}

fn aerial_agx_pass(
    view: ViewQuery<(
        &ViewTarget,
        &DynamicUniformIndex<AshfoxAerialAgxSettings>,
        &ViewUniformOffset,
        &AerialAgxBindGroup,
        &AerialAgxPipelineId,
    )>,
    pipeline_cache: Res<PipelineCache>,
    mut ctx: RenderContext,
) {
    let (view_target, settings_idx, view_idx, bind_group, pipe_id) = view.into_inner();
    let Some(pipeline) = pipeline_cache.get_render_pipeline(pipe_id.id) else {
        return;
    };
    let post = view_target.post_process_write();
    let bg = bind_group.cache.get_current_bind_group(post.source);
    let desc = RenderPassDescriptor {
        label: Some("ashfox_aerial_agx_pass"),
        color_attachments: &[Some(RenderPassColorAttachment {
            view: post.destination,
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
    pass.set_bind_group(0, bg, &[settings_idx.index(), view_idx.offset]);
    pass.draw(0..3, 0..1);
}
