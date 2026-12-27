//! The two materials all tiles share: voxel terrain over texture arrays, and the water of the
//! look. Both follow the look plan and the weather.

use super::look::AshfoxRegionalLook;
use ashfox_bevy_foundation::regional::{RegionalLayer, RegionalLightWhen, RegionalTextureArray};
use ashfox_bevy_look::wet_material::{AshfoxWetParams, AshfoxWetnessState, build_wet_kernel_wgsl};
use ashfox_bevy_look::{
    AshfoxLookRegistry, AshfoxWaterExtension, AshfoxWaterMaterial, AshfoxWaterParams,
};
use bevy::asset::{Asset, Assets, Handle, uuid_handle};
use bevy::color::Color;
use bevy::ecs::system::{Res, ResMut};
use bevy::image::Image;
use bevy::math::{UVec4, Vec4};
use bevy::mesh::MeshVertexBufferLayoutRef;
use bevy::pbr::{
    ExtendedMaterial, MaterialExtension, MaterialExtensionKey, MaterialExtensionPipeline,
    StandardMaterial,
};
use bevy::reflect::TypePath;
use bevy::render::render_resource::{
    AsBindGroup, RenderPipelineDescriptor, ShaderType, SpecializedMeshPipelineError,
};
use bevy::shader::{Shader, ShaderRef};
use bevy::time::Time;
use std::f32::consts::PI;

pub(crate) const TERRAIN_SHADER: Handle<Shader> =
    uuid_handle!("5d0c1a77-3b1e-4f0a-9a52-0c5b7e2f9a11");
pub(crate) const VERTEX_SHADER: Handle<Shader> =
    uuid_handle!("b56aaf99-a136-4811-974e-e8d48dc66856");

pub(crate) fn vertex_shader() -> Shader {
    Shader::from_wesl(
        include_str!("terrain_vertex.wgsl"),
        "ashfox_regional_vertex.wesl",
    )
}

const CREVICE: &str = include_str!("terrain_crevice.wgsl");

pub(crate) fn terrain_shader() -> Shader {
    let wet = build_wet_kernel_wgsl();
    let source = format!("{}\n{CREVICE}\n{wet}", include_str!("terrain.wgsl"));
    Shader::from_wesl(source, "ashfox_regional_terrain.wesl")
}

#[derive(Clone, Copy, Debug, ShaderType)]
pub(crate) struct TerrainParams {
    lamp: Vec4,
    /// x: weight of the bounce tint, y: gain of what layers give off, z: tiles per metre, w: tile side in metres.
    tint: Vec4,
    layers: [UVec4; 64],
    /// What a layer gives off per texel.
    glow: [Vec4; 256],
}

#[derive(Asset, AsBindGroup, TypePath, Clone, Debug)]
pub(crate) struct RegionalTerrain {
    #[uniform(100)]
    params: TerrainParams,
    #[texture(101, dimension = "2d_array")]
    #[sampler(102)]
    base: Handle<Image>,
    #[texture(103, dimension = "2d_array")]
    mr: Handle<Image>,
    #[texture(104, dimension = "2d_array")]
    normal: Handle<Image>,
    #[uniform(105)]
    wet: AshfoxWetParams,
}

impl MaterialExtension for RegionalTerrain {
    fn vertex_shader() -> ShaderRef {
        VERTEX_SHADER.clone().into()
    }

    fn prepass_vertex_shader() -> ShaderRef {
        Self::vertex_shader()
    }

    fn deferred_vertex_shader() -> ShaderRef {
        Self::vertex_shader()
    }

    fn specialize(
        _pipeline: &MaterialExtensionPipeline,
        descriptor: &mut RenderPipelineDescriptor,
        layout: &MeshVertexBufferLayoutRef,
        _key: MaterialExtensionKey<Self>,
    ) -> Result<(), SpecializedMeshPipelineError> {
        use super::mesh::{GRID, LIGHT, SURFACE};
        descriptor.vertex.buffers = vec![layout.0.get_layout(&[
            GRID.at_shader_location(0),
            SURFACE.at_shader_location(1),
            LIGHT.at_shader_location(2),
        ])?];
        // Native forward and prepass varyings for the decoded values.
        for flag in [
            "VERTEX_POSITIONS",
            "VERTEX_NORMALS",
            "VERTEX_UVS",
            "VERTEX_UVS_A",
            "VERTEX_UVS_B",
            "VERTEX_COLORS",
        ] {
            descriptor.vertex.shader_defs.push(flag.into());
            if let Some(fragment) = &mut descriptor.fragment {
                fragment.shader_defs.push(flag.into());
            }
        }
        Ok(())
    }

    fn fragment_shader() -> ShaderRef {
        TERRAIN_SHADER.clone().into()
    }
}

pub(crate) type RegionalTerrainMaterial = ExtendedMaterial<StandardMaterial, RegionalTerrain>;

/// Packs the layer table of the ground for the shader.
fn layer_table(layers: &[RegionalLayer]) -> ([UVec4; 64], [Vec4; 256]) {
    let mut table = [UVec4::ZERO; 64];
    let mut glow = [Vec4::ZERO; 256];
    for (at, layer) in layers.iter().take(256).enumerate() {
        let unit = |value: f32| (value.clamp(0.0, 1.0) * 255.0).round() as u32;
        table[at / 4][at % 4] =
            unit(layer.porosity) | unit(layer.puddle_affinity) << 8 | u32::from(layer.wet) << 16;
        if let Some(emissive) = layer.emissive {
            let [r, g, b] = emissive.rgb.map(|v| v as f32 * emissive.intensity);
            glow[at] = Vec4::new(r, g, b, 0.0);
        }
    }
    (table, glow)
}

/// The terrain material over the base, packed channel and normal arrays.
pub(crate) fn terrain_material(
    array: &RegionalTextureArray,
    block_meters: f64,
    tile_blocks: u32,
    [base, mr, normal]: [Handle<Image>; 3],
) -> RegionalTerrainMaterial {
    let (layers, glow) = layer_table(&array.layers);
    ExtendedMaterial {
        base: StandardMaterial {
            base_color: Color::WHITE,
            perceptual_roughness: 1.0,
            metallic: 0.0,
            ..Default::default()
        },
        extension: RegionalTerrain {
            params: TerrainParams {
                lamp: Vec4::ZERO,
                tint: Vec4::new(
                    0.0,
                    0.0,
                    block_meters.recip() as f32,
                    (block_meters * f64::from(tile_blocks)) as f32,
                ),
                layers,
                glow,
            },
            base,
            mr,
            normal,
            wet: AshfoxWetParams::default(),
        },
    }
}

pub(crate) fn water_material() -> AshfoxWaterMaterial {
    AshfoxWaterExtension::material(
        StandardMaterial {
            double_sided: true,
            cull_mode: None,
            ..Default::default()
        },
        AshfoxWaterParams::default(),
    )
}

/// Carries the look plan and the weather into the two materials.
pub(crate) fn sync_surfaces(
    registry: Option<Res<AshfoxLookRegistry>>,
    look: Res<AshfoxRegionalLook>,
    (weather, time): (Option<Res<AshfoxWetnessState>>, Option<Res<Time>>),
    terrain: Option<ResMut<Assets<RegionalTerrainMaterial>>>,
    clusters: Option<ResMut<Assets<super::clusters::ClusterMaterial>>>,
    water: Option<ResMut<Assets<AshfoxWaterMaterial>>>,
    state: Res<crate::regional::plugin::AshfoxRegionalState>,
) {
    let plan = registry.as_ref().and_then(|r| r.get(&look.key));
    let surfaces = state
        .open
        .as_ref()
        .and_then(|o| o.picture.surfaces.as_ref());
    let (Some(plan), Some(surfaces)) = (plan, surfaces) else {
        return;
    };
    let seconds = time.map_or(0.0, |t| t.elapsed_secs());
    let weather = weather.map_or_else(AshfoxWetnessState::default, |w| *w);
    if let Some(mut materials) = clusters {
        for (_, material) in materials.iter_mut() {
            material.base.extension.layers.glow_gain = plan.emissive.stage_gain;
            material
                .base
                .extension
                .params
                .apply_state(plan, weather, seconds);
        }
    }
    if let Some(mut materials) = terrain
        && let Some(mut material) = materials.get_mut(&surfaces.terrain)
    {
        // A full baked pool is lit as by one candela at one metre, in the units of the lamps.
        let glow =
            plan.emissive.emission_level * plan.emissive.candela(RegionalLightWhen::Interior) / PI;
        let [r, g, b] = plan.emissive.block_light_linear;
        material.extension.params.lamp = Vec4::new(r, g, b, glow);
        material.extension.params.tint.x = 1.0 - plan.emissive.emission_level;
        material.extension.params.tint.y = plan.emissive.stage_gain;
        material.extension.wet.apply_state(plan, weather, seconds);
    }
    if let Some(mut materials) = water
        && let Some(mut material) = materials.get_mut(&surfaces.water)
    {
        let params = &mut material.extension.params;
        // A regional world has one water body, and every tile's water is of it.
        if let Some(body) = plan.water.first() {
            params.apply_body(body);
        }
        params.apply_plan(plan, seconds, weather.rain_intensity);
    }
}

#[test]
fn regional_water_transmits_the_bed_once_from_either_face() {
    use ashfox_bevy_look::{AshfoxLookPlugin, AshfoxWaterMaterial as Water};
    use bevy::render::{RenderPlugin, render_resource::TextureFormat, view::screenshot::*};
    use bevy::{camera::RenderTarget, core_pipeline::prepass::DepthPrepass, prelude::*};
    use bevy::{core_pipeline::tonemapping::Tonemapping, pbr::ScreenSpaceTransmission as Sst};
    let (mut a, mut render) = (App::new(), RenderPlugin::default());
    render.synchronous_pipeline_compilation = true;
    a.add_plugins((DefaultPlugins.set(render), AshfoxLookPlugin::new()));
    a.finish();
    a.cleanup();
    let w = a.world_mut();
    let image = Image::new_target_texture(32, 32, TextureFormat::Rgba16Float, None);
    let image: Handle<Image> = w.add_asset(image);
    let at = Transform::from_xyz(0.0, 5.0, 0.0).looking_at(Vec3::ZERO, Vec3::Z);
    let into = (RenderTarget::from(image.clone()), at, Tonemapping::None);
    let eye = (Camera3d::default(), DepthPrepass, Sst::default(), into);
    w.spawn(eye);
    let mut bed = StandardMaterial::from_color(Color::linear_rgb(0.5, 0.5, 0.5));
    bed.unlit = true;
    let bed: Handle<StandardMaterial> = w.add_asset(bed);
    let mut clear = water_material();
    let p = &mut clear.extension.params;
    (p.sky_color, p.horizon_color, p.sun_color) = default();
    p.sun_dir = Vec3::Y;
    let mut water = clear.clone();
    let (k, p) = (Vec3::new(0.62, 0.28, 0.24), &mut water.extension.params);
    (p.extinction_rgb, p.shore_extinction_rgb) = (k, k);
    let [water, clear]: [Handle<Water>; 2] = [water, clear].map(|m| w.add_asset(m));
    let plane = w.add_asset(Mesh::from(Plane3d::new(Vec3::Y, Vec2::splat(9.0))));
    let below = Transform::from_xyz(0.0, -1.0, 0.0);
    w.spawn((Mesh3d(plane.clone()), MeshMaterial3d(bed.clone()), below));
    let top = w.spawn((Mesh3d(plane), MeshMaterial3d(water.clone()))).id();
    let shot = |a: &mut App| {
        (0..8).for_each(|_| a.update());
        let (tx, rx) = std::sync::mpsc::channel();
        let mut shot = a.world_mut().spawn(Screenshot::image(image.clone()));
        shot.observe(move |s: On<ScreenshotCaptured>| {
            let _ = tx.send(s.image.get_color_at(16, 16).unwrap().to_linear().to_vec3());
        });
        let mut frames = std::iter::repeat_with(|| a.update());
        frames.find_map(|_| rx.try_recv().ok()).unwrap()
    };

    // One metre to the bed and one back up to the overhead sun.
    for (angle, rgb) in [(0., Vec3::splat(0.5)), (PI, Vec3::new(0.8, 0.3, 0.6))] {
        let w = a.world_mut();
        w.resource_mut::<Assets<StandardMaterial>>()
            .get_mut(&bed)
            .unwrap()
            .base_color = Color::linear_rgb(rgb.x, rgb.y, rgb.z);
        w.entity_mut(top).insert((
            Transform::from_rotation(Quat::from_rotation_x(angle)),
            MeshMaterial3d(clear.clone()),
        ));
        let reference = shot(&mut a);
        a.world_mut()
            .entity_mut(top)
            .insert(MeshMaterial3d(water.clone()));
        let shallow = shot(&mut a);
        assert!(
            (reference - rgb * 0.98).abs().max_element() < 0.01,
            "{reference}"
        );
        assert!(
            (shallow - reference * (-2.0 * k).exp()).abs().max_element() < 0.01,
            "{shallow} through {reference}"
        );
    }
}
