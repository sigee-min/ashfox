//! Bevy 0.20.1 `MaterialExtension` binding `glass.wgsl` onto window glass meshes.
//!
//! Uses `ExtendedMaterial<crate::post::AshfoxAirMaterial, AshfoxGlassExtension>` wrapping the single
//! canonical dielectric glass kernels (`glass.wgsl`, IOR 1.5, zero unlit amber defaults).

use crate::materials::{DIELECTRIC_LIGHTING, GLASS_ROUGHNESS, GLASS_SHADER_WGSL};
use bevy::asset::{Asset, Handle, uuid_handle};
use bevy::material::AlphaMode;
use bevy::math::Vec3;
use bevy::pbr::{ExtendedMaterial, MaterialExtension};
use bevy::reflect::TypePath;
use bevy::render::render_resource::{AsBindGroup, ShaderType};
use bevy::shader::{Shader, ShaderRef};

/// Fixed internal handle for the Bevy `MaterialExtension` shader built from `glass.wgsl`.
pub const GLASS_EXT_SHADER_HANDLE: Handle<Shader> =
    uuid_handle!("5d2f81b3-7c4a-4e29-a610-3b9f5e02c714");

/// 16-byte-aligned uniform block matching `AshfoxGlassUniform` in the extension shader.
#[derive(Clone, Copy, Debug, PartialEq, ShaderType)]
pub struct AshfoxGlassParams {
    /// Linear glass transmission tint.
    pub tint_linear: Vec3,
    /// Pane thickness in meters.
    pub thickness_m: f32,
    /// Authored linear HDR emissive radiance.
    pub emissive_linear: Vec3,
    /// Perceptual dielectric glass roughness.
    pub roughness: f32,
}

impl Default for AshfoxGlassParams {
    fn default() -> Self {
        Self {
            tint_linear: Vec3::new(0.88, 0.94, 0.98),
            thickness_m: 0.04,
            emissive_linear: Vec3::ZERO,
            roughness: GLASS_ROUGHNESS as f32,
        }
    }
}

/// Bevy 0.20.1 `MaterialExtension` carrying dielectric pane parameters.
#[derive(Asset, TypePath, AsBindGroup, Debug, Clone, Default)]
pub struct AshfoxGlassExtension {
    /// Glass pane parameters bound at `@group(3) @binding(100)`.
    #[uniform(100)]
    pub params: AshfoxGlassParams,
}

impl MaterialExtension for AshfoxGlassExtension {
    fn fragment_shader() -> ShaderRef {
        ShaderRef::Handle(GLASS_EXT_SHADER_HANDLE.clone())
    }

    fn alpha_mode() -> Option<AlphaMode> {
        Some(AlphaMode::Premultiplied)
    }
}

/// Single-pass dielectric material for glTF primitives marked with `ashfoxPane`.
pub type AshfoxGlassMaterial =
    ExtendedMaterial<crate::post::AshfoxAirMaterial, AshfoxGlassExtension>;

const GLASS_EXT_HEADER: &str = r#"
import bevy_pbr::render::{
    forward_io::{VertexOutput, FragmentOutput},
    mesh_view_bindings::view,
    pbr_fragment::pbr_input_from_standard_material,
    pbr_functions::main_pass_post_lighting_processing,
};
@if(DISTANCE_FOG) import bevy_pbr::render::mesh_view_bindings::fog;

"#;

const GLASS_EXT_ENTRY: &str = r#"
struct AshfoxGlassUniform {
    tint_linear: vec3<f32>,
    thickness_m: f32,
    emissive_linear: vec3<f32>,
    roughness: f32,
}

@group(3) @binding(100)
var<uniform> glass: AshfoxGlassUniform;

@fragment
fn fragment(
    vertex_output: VertexOutput,
    @builtin(front_facing) is_front: bool,
) -> FragmentOutput {
    let in = vertex_output;
    var pbr_input = pbr_input_from_standard_material(in, is_front);
    var n = normalize(in.world_normal);
    if (!is_front) {
        n = -n;
    }
    let v = normalize(view.world_position - in.world_position.xyz);
    let cos_theta = max(dot(n, v), 0.0);
    let light = surface_light(in.position, in.world_position, n, v, glass.roughness, ASHFOX_GLASS_F0);
    let refl = light.sky * view.exposure;
    let em = max(glass.emissive_linear, vec3<f32>(0.0)) * view.exposure;
    var transmission = glass.tint_linear;
    @if(ASHFOX_VOXEL_PAGES) {
        transmission = in.color.rgb;
    }
    let resolved = ashfox_glass_resolve(
        refl,
        em,
        transmission,
        glass.thickness_m,
        cos_theta,
    );
    var out: FragmentOutput;
    var radiance = resolved + vec4<f32>(light.glint * view.exposure, 0.0);
    // Native fog expects straight color. Restore premultiplication before blending.
    @if(DISTANCE_FOG) { if fog.base_color.a > 0.0 { radiance = vec4<f32>(radiance.rgb / resolved.a, resolved.a); } }
    out.color = main_pass_post_lighting_processing(pbr_input, ashfox_air(radiance, in.world_position.xyz, resolved.a));
    @if(DISTANCE_FOG) { if fog.base_color.a > 0.0 { out.color = vec4<f32>(out.color.rgb * resolved.a, resolved.a); } }
    return out;
}
"#;

/// Builds the Bevy 0.20.1 WESL shader asset wrapping `glass.wgsl` as the single kernel source.
pub fn build_glass_extension_shader() -> Shader {
    let source = format!(
        "{GLASS_EXT_HEADER}\n{DIELECTRIC_LIGHTING}\n{GLASS_SHADER_WGSL}\n{GLASS_EXT_ENTRY}"
    );
    crate::post::air_shader(&source, "ashfox://look/glass.wgsl")
}
