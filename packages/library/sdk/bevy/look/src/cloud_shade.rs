//! Cloud shade of the sun: one world-anchored light map for each sun, which Bevy multiplies
//! into all direct sunlight as a light texture, on top of the shadow map.

use crate::AshfoxLookRegistry;
use crate::atmosphere::ASHFOX_ATMOSPHERE_WGSL;
use crate::render::{AshfoxLookCamera, AshfoxLookSun};
use bevy::app::App;
use bevy::asset::{Assets, Handle, RenderAssetUsages};
use bevy::ecs::component::Component;
use bevy::ecs::entity::Entity;
use bevy::ecs::schedule::IntoScheduleConfigs;
use bevy::ecs::system::{Commands, Query, Res, ResMut};
use bevy::image::{Image, ImageSampler};
use bevy::light::{DirectionalLight, DirectionalLightTexture};
use bevy::math::{Vec3, Vec4};
use bevy::render::RenderApp;
use bevy::render::extract_component::{
    ComponentUniforms, DynamicUniformIndex, ExtractComponent, ExtractComponentPlugin,
    UniformComponentPlugin,
};
use bevy::render::render_asset::RenderAssets;
use bevy::render::render_resource::binding_types::{texture_storage_2d, uniform_buffer};
use bevy::render::render_resource::{
    BindGroupEntries, BindGroupLayoutDescriptor, BindGroupLayoutEntries, CachedComputePipelineId,
    ComputePassDescriptor, ComputePipelineDescriptor, Extent3d, PipelineCache, ShaderStages,
    ShaderType, StorageTextureAccess, TextureDimension, TextureFormat, TextureUsages,
};
use bevy::render::renderer::{RenderContext, RenderDevice, RenderGraph, RenderGraphSystems};
use bevy::render::texture::GpuImage;
use bevy::shader::Shader;
use bevy::time::Time;
use bevy::transform::components::{GlobalTransform, Transform};

/// Texels along the map.
const SIZE: u32 = 512;
/// Half the side of the map in metres while the views stay close together.
const HALF_M: f32 = 2048.;

#[derive(Component, ExtractComponent, Clone, Copy, ShaderType)]
#[extract_app(RenderApp)]
pub(crate) struct CloudShade {
    center: Vec4,
    right: Vec4,
    up: Vec4,
    sun: Vec4,
    deck: Vec4,
    time: Vec4,
}

#[derive(Component, ExtractComponent, Clone)]
#[extract_app(RenderApp)]
pub(crate) struct CloudShadeMap(Handle<Image>);

type Sun = (
    Entity,
    &'static AshfoxLookSun,
    &'static mut Transform,
    Option<&'static CloudShadeMap>,
);

/// Gives each sun under a cloud deck its map, laid over every view of the same plan.
pub(crate) fn sync_cloud_shade(
    registry: Res<AshfoxLookRegistry>,
    time: Option<Res<Time>>,
    images: Option<ResMut<Assets<Image>>>,
    cameras: Query<(&AshfoxLookCamera, &GlobalTransform)>,
    mut suns: Query<Sun, bevy::ecs::query::With<DirectionalLight>>,
    mut commands: Commands,
) {
    let Some(mut images) = images else {
        return;
    };
    for (entity, marker, mut transform, map) in &mut suns {
        let toward = transform.back().as_vec3();
        // At night the same light is the moon, which the deck leaves alone.
        let sky = registry.get(&marker.key).map(|p| p.sky).filter(|s| {
            s.cloud_coverage > 0.001
                && s.cloud_density > 0.001
                && s.sun_dir[1].min(toward.y) > 0.004
        });
        let Some(sky) = sky else {
            if map.is_some() {
                commands
                    .entity(entity)
                    .remove::<(CloudShade, CloudShadeMap, DirectionalLightTexture)>();
            }
            continue;
        };
        // The views in the plane of the map.
        let (right, up) = (transform.right().as_vec3(), transform.up().as_vec3());
        let (mut low, mut high) = (bevy::math::Vec2::MAX, bevy::math::Vec2::MIN);
        for (_, eye) in cameras.iter().filter(|(c, _)| c.key == marker.key) {
            let eye = eye.translation();
            let at = bevy::math::Vec2::new(eye.dot(right), eye.dot(up));
            (low, high) = (low.min(at), high.max(at));
        }
        if low.x > high.x {
            (low, high) = Default::default();
        }
        // The side doubles and the centre steps by whole texels, so the shade does not swim.
        let spread = (high - low).max_element() * 0.5 / HALF_M;
        let half = HALF_M * (1. + spread).log2().ceil().exp2();
        let texel = 2. * half / SIZE as f32;
        let at = (((low + high) * 0.5) / texel).round() * texel;
        let center: Vec3 = right * at.x + up * at.y;
        let placed = transform
            .with_translation(center)
            .with_scale(Vec3::splat(half));
        if *transform != placed {
            *transform = placed;
        }
        commands.entity(entity).insert(CloudShade {
            center: center.extend(half),
            right: right.extend(0.),
            up: up.extend(0.),
            sun: toward.extend(sky.cloud_altitude),
            deck: Vec4::new(
                sky.cloud_coverage,
                sky.cloud_density,
                sky.cloud_contrast,
                sky.rain_haze,
            ),
            time: Vec4::new(time.as_ref().map_or(0., |t| t.elapsed_secs()), 0., 0., 0.),
        });
        if map.is_none() {
            // White until the first pass has run: a clear sky, not a dead sun.
            let mut image = Image::new_fill(
                Extent3d {
                    width: SIZE,
                    height: SIZE,
                    depth_or_array_layers: 1,
                },
                TextureDimension::D2,
                &[255; 4],
                TextureFormat::Rgba8Unorm,
                RenderAssetUsages::RENDER_WORLD,
            );
            image.texture_descriptor.usage |= TextureUsages::STORAGE_BINDING;
            image.sampler = ImageSampler::linear();
            let image = images.add(image);
            commands.entity(entity).insert((
                CloudShadeMap(image.clone()),
                DirectionalLightTexture { image, tiled: true },
            ));
        }
    }
}

#[derive(bevy::ecs::resource::Resource)]
struct CloudShadePipeline {
    layout: BindGroupLayoutDescriptor,
    id: CachedComputePipelineId,
}

/// Adds the pass that writes the maps before any camera draws.
pub(crate) fn finish_cloud_shade(app: &mut App) {
    // The sky's own density and wind, without the parts that need its view.
    let density = ASHFOX_ATMOSPHERE_WGSL
        .split("// @ashfox:generated-end cloudDensity")
        .next()
        .unwrap_or_default();
    let Some(shader) = app
        .world_mut()
        .get_resource_mut::<Assets<Shader>>()
        .map(|mut shaders| {
            shaders.add(Shader::from_wesl(
                format!("{density}\n{}", include_str!("cloud_shade.wgsl")),
                "ashfox_cloud_shade.wesl",
            ))
        })
    else {
        return;
    };
    if app.get_sub_app(RenderApp).is_none() {
        return;
    }
    app.add_plugins((
        ExtractComponentPlugin::<CloudShade>::default(),
        ExtractComponentPlugin::<CloudShadeMap>::default(),
        UniformComponentPlugin::<CloudShade>::default(),
    ));
    let render = app.sub_app_mut(RenderApp);
    let layout = BindGroupLayoutDescriptor::new(
        "ashfox_cloud_shade",
        &BindGroupLayoutEntries::sequential(
            ShaderStages::COMPUTE,
            (
                uniform_buffer::<CloudShade>(true),
                texture_storage_2d(TextureFormat::Rgba8Unorm, StorageTextureAccess::WriteOnly),
            ),
        ),
    );
    let id = render
        .world()
        .resource::<PipelineCache>()
        .queue_compute_pipeline(ComputePipelineDescriptor {
            layout: vec![layout.clone()],
            shader,
            entry_point: Some("cloud_shade".into()),
            ..Default::default()
        });
    render
        .insert_resource(CloudShadePipeline { layout, id })
        .add_systems(
            RenderGraph,
            write_cloud_shade.in_set(RenderGraphSystems::Begin),
        );
}

fn write_cloud_shade(
    suns: Query<(&DynamicUniformIndex<CloudShade>, &CloudShadeMap)>,
    uniforms: Res<ComponentUniforms<CloudShade>>,
    images: Res<RenderAssets<GpuImage>>,
    pipeline: Res<CloudShadePipeline>,
    cache: Res<PipelineCache>,
    device: Res<RenderDevice>,
    mut ctx: RenderContext,
) {
    let Some(compute) = cache.get_compute_pipeline(pipeline.id) else {
        return;
    };
    let Some(uniform) = uniforms.binding() else {
        return;
    };
    for (index, map) in &suns {
        let Some(image) = images.get(&map.0) else {
            continue;
        };
        let bind = device.create_bind_group(
            "ashfox_cloud_shade",
            &cache.get_bind_group_layout(&pipeline.layout),
            &BindGroupEntries::sequential((uniform.clone(), &image.texture_view)),
        );
        let mut pass = ctx
            .command_encoder()
            .begin_compute_pass(&ComputePassDescriptor {
                label: Some("ashfox_cloud_shade"),
                ..Default::default()
            });
        pass.set_pipeline(compute);
        pass.set_bind_group(0, &bind, &[index.index()]);
        pass.dispatch_workgroups(SIZE / 8, SIZE / 8, 1);
    }
}
