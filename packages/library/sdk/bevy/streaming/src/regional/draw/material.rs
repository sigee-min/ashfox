//! The two materials all tiles share: voxel terrain over texture arrays, and the water of the
//! look. Both follow the look plan and the weather.

use ashfox_bevy_look::wet_material::{AshfoxWetParams, AshfoxWetnessState, build_wet_kernel_wgsl};
use ashfox_bevy_look::{
    AshfoxLookRegistry, AshfoxWaterExtension, AshfoxWaterMaterial, AshfoxWaterParams,
    BASE_EXPOSURE_LINEAR_SCALE,
};
use bevy::asset::{Asset, Assets, Handle, uuid_handle};
use bevy::color::Color;
use bevy::ecs::system::{Res, ResMut};
use bevy::image::Image;
use bevy::material::AlphaMode;
use bevy::math::{UVec4, Vec4};
use bevy::pbr::{ExtendedMaterial, MaterialExtension, StandardMaterial};
use bevy::reflect::TypePath;
use bevy::render::render_resource::{AsBindGroup, ShaderType};
use bevy::shader::{Shader, ShaderRef};
use bevy::time::Time;
use serde_json::Value;
use std::f32::consts::PI;

pub(crate) const TERRAIN_SHADER: Handle<Shader> =
    uuid_handle!("5d0c1a77-3b1e-4f0a-9a52-0c5b7e2f9a11");
const CREVICE: &str = include_str!("../../terrain_crevice.wgsl");

pub(crate) fn terrain_shader() -> Shader {
    let wet = build_wet_kernel_wgsl();
    let source = format!("{}\n{CREVICE}\n{wet}", include_str!("terrain.wgsl"));
    Shader::from_wesl(source, "ashfox_regional_terrain.wesl")
}

#[derive(Clone, Copy, Debug, ShaderType)]
pub(crate) struct TerrainParams {
    lamp: Vec4,
    tint: Vec4,
    layers: [UVec4; 64],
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
    fn fragment_shader() -> ShaderRef {
        TERRAIN_SHADER.clone().into()
    }
}

pub(crate) type RegionalTerrainMaterial = ExtendedMaterial<StandardMaterial, RegionalTerrain>;

/// Packs the layer table of the terrain mesh for the shader.
fn layer_table(extras: &Value) -> Option<[UVec4; 64]> {
    let basin = u32::from(extras["hasBasinPotential"].as_bool().unwrap_or(false));
    let mut table = [UVec4::ZERO; 64];
    for (at, layer) in extras["layers"].as_array()?.iter().take(256).enumerate() {
        let unit = |name: &str| {
            let value = layer[name].as_f64().unwrap_or(0.0).clamp(0.0, 1.0);
            (value * 255.0).round() as u32
        };
        let wet = u32::from(layer["wet"].as_bool().unwrap_or(true));
        table[at / 4][at % 4] =
            unit("porosity") | unit("puddleAffinity") << 8 | wet << 16 | basin << 17;
    }
    Some(table)
}

/// The terrain material over the base, packed channel and normal arrays.
pub(crate) fn terrain_material(
    layers: &Value,
    [base, mr, normal]: [Handle<Image>; 3],
) -> Option<RegionalTerrainMaterial> {
    Some(ExtendedMaterial {
        base: StandardMaterial {
            base_color: Color::WHITE,
            perceptual_roughness: 1.0,
            metallic: 0.0,
            ..Default::default()
        },
        extension: RegionalTerrain {
            params: TerrainParams {
                lamp: Vec4::ZERO,
                tint: Vec4::ZERO,
                layers: layer_table(layers)?,
            },
            base,
            mr,
            normal,
            wet: AshfoxWetParams::default(),
        },
    })
}

pub(crate) fn water_material() -> AshfoxWaterMaterial {
    ExtendedMaterial {
        base: StandardMaterial {
            alpha_mode: AlphaMode::Blend,
            double_sided: true,
            cull_mode: None,
            ..Default::default()
        },
        extension: AshfoxWaterExtension {
            params: AshfoxWaterParams::default(),
        },
    }
}

/// Carries the look plan and the weather into the two materials.
pub(crate) fn sync_surfaces(
    registry: Option<Res<AshfoxLookRegistry>>,
    weather: Option<Res<AshfoxWetnessState>>,
    time: Option<Res<Time>>,
    terrain: Option<ResMut<Assets<RegionalTerrainMaterial>>>,
    water: Option<ResMut<Assets<AshfoxWaterMaterial>>>,
    draw: Res<super::RegionalDraw>,
) {
    let plan = registry.as_ref().and_then(|r| r.values().next());
    let (Some(plan), Some(surfaces)) = (plan, draw.surfaces()) else {
        return;
    };
    let seconds = time.map_or(0.0, |t| t.elapsed_secs());
    let weather = weather.map_or_else(AshfoxWetnessState::default, |w| *w);
    if let Some(mut materials) = terrain
        && let Some(mut material) = materials.get_mut(&surfaces.terrain)
    {
        // A full baked pool is lit as by one candela at one metre, in the units of the lamps.
        let glow = plan.emissive.emission_level / (BASE_EXPOSURE_LINEAR_SCALE * PI);
        let [r, g, b] = plan.emissive.block_light_linear;
        material.extension.params.lamp = Vec4::new(r, g, b, glow);
        material.extension.params.tint.x = 1.0 - plan.emissive.emission_level;
        material.extension.wet.apply_state(plan, weather, seconds);
    }
    if let Some(mut materials) = water
        && let Some(mut material) = materials.get_mut(&surfaces.water)
    {
        let params = &mut material.extension.params;
        params.apply_plan(plan, seconds, weather.rain_intensity);
    }
}
