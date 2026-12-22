//! Bevy 0.20.1 `MaterialExtension` binding runtime wetness, Lekner-Dorf darkening,
//! flattened rain-film normals, and macro puddles onto solid PBR meshes.
//!
//! Shares [`WET_SHADER_WGSL`] so PR #3672's reserved `AshfoxTerrainArrayExtension` can call
//! `ashfox_eval_wet_surface(...)` directly before `apply_pbr_lighting(pbr_input)`.

use crate::atmosphere::{NIGHT_STORM_GLOW_HORIZON, NIGHT_STORM_GLOW_ZENITH, eval_physical_sky};
use crate::materials::WET_SHADER_WGSL;
use crate::{AshfoxLookPlan, LookStage};
use bevy::asset::{Asset, Handle, uuid_handle};
use bevy::ecs::resource::Resource;
use bevy::math::Vec3;
use bevy::pbr::{ExtendedMaterial, MaterialExtension, StandardMaterial};
use bevy::reflect::TypePath;
use bevy::render::render_resource::{AsBindGroup, ShaderType};
use bevy::shader::{Shader, ShaderRef};

/// Fixed internal handle for the Bevy `MaterialExtension` shader built from `wet.wgsl`.
pub const WET_EXT_SHADER_HANDLE: Handle<Shader> =
    uuid_handle!("4a7d93c1-2e8b-4f10-b5d4-9e0c6a21f408");

/// Runtime wetness control resource shared across water, glass, and solid wet extensions.
#[derive(Resource, Clone, Copy, Debug, PartialEq)]
pub struct AshfoxWetnessState {
    /// Global surface wetness in `[0, 1]`.
    pub surface_wetness: f32,
    /// Active rain intensity in `[0, 1]`.
    pub rain_intensity: f32,
    /// Macro puddle coverage factor in `[0, 1]`.
    pub puddle_coverage: f32,
    /// Raindrop ripple animation rate multiplier.
    pub ripple_rate: f32,
}

impl Default for AshfoxWetnessState {
    fn default() -> Self {
        Self {
            surface_wetness: 0.0,
            rain_intensity: 0.0,
            puddle_coverage: 0.0,
            ripple_rate: 1.0,
        }
    }
}

impl AshfoxWetnessState {
    /// Derives default wetness state from an active [`AshfoxLookPlan`].
    pub fn from_plan(plan: &AshfoxLookPlan) -> Self {
        let rainy = plan.fog.density > 0.008;
        Self {
            surface_wetness: if rainy { 0.9 } else { 0.0 },
            rain_intensity: if rainy { 0.78 } else { 0.0 },
            puddle_coverage: if rainy { 0.85 } else { 0.0 },
            ripple_rate: 1.0,
        }
    }
}

/// 16-byte-aligned uniform block matching `struct AshfoxWetParams` in `wet.wgsl`.
#[derive(Clone, Copy, Debug, PartialEq, ShaderType)]
pub struct AshfoxWetParams {
    /// Global surface wetness in `[0, 1]`.
    pub surface_wetness: f32,
    /// Precipitation intensity in `[0, 1]`.
    pub rain_intensity: f32,
    /// Macro puddle coverage factor in `[0, 1]`.
    pub puddle_coverage: f32,
    /// Ripple animation time in seconds.
    pub ripple_time: f32,
    /// Linear horizon sky radiance (cd/m², scaled by daylight).
    pub env_horizon: Vec3,
    /// Horizon daylight scalar in `[0, 1]`.
    pub daylight: f32,
    /// Linear zenith sky radiance (cd/m², scaled by daylight).
    pub env_zenith: Vec3,
    /// Storm overcast factor in `[0, 1]`.
    pub storm: f32,
    /// Surface porosity in `[0, 1]`.
    pub porosity: f32,
    /// Static puddle accumulation affinity in `[0, 1]`.
    pub surf_affinity: f32,
    /// `1.0` when surface has basin/puddle eligibility data, else `0.0`.
    pub has_basin: f32,
    /// Cloud deck coverage in `[0, 1]`.
    pub cloud_cover: f32,
}

impl Default for AshfoxWetParams {
    fn default() -> Self {
        Self {
            surface_wetness: 0.0,
            rain_intensity: 0.0,
            puddle_coverage: 0.0,
            ripple_time: 0.0,
            env_horizon: Vec3::ZERO,
            daylight: 1.0,
            env_zenith: Vec3::ZERO,
            storm: 0.0,
            porosity: 0.42,
            surf_affinity: 0.85,
            has_basin: 1.0,
            cloud_cover: 0.0,
        }
    }
}

impl AshfoxWetParams {
    /// Updates runtime wetness and live sky-miss radiance from `plan` and `wet`.
    pub fn apply_state(&mut self, plan: &AshfoxLookPlan, wet: AshfoxWetnessState, time_s: f32) {
        self.surface_wetness = wet.surface_wetness.clamp(0.0, 1.0);
        self.rain_intensity = wet.rain_intensity.clamp(0.0, 1.0);
        self.puddle_coverage = wet.puddle_coverage.clamp(0.0, 1.0);
        self.ripple_time = time_s * wet.ripple_rate.max(0.0);
        self.daylight = match plan.stage {
            LookStage::Noon => 1.0,
            LookStage::GoldenHour => 0.55,
            LookStage::Dawn => 0.42,
            LookStage::Night => 0.0,
        };
        // Convert post-exposure physical sky radiance to pre-exposure cd/m² so shaders that
        // multiply `sky_miss * view.exposure` (wet extension & terrain array) match `aerial_agx.wgsl`.
        let inv_exp = if plan.exposure.linear_scale > 1e-6 {
            1.0 / plan.exposure.linear_scale
        } else {
            1.0
        };
        self.env_horizon =
            Vec3::from_array(eval_physical_sky([0.0, 0.08, -1.0], &plan.sky)) * inv_exp;
        self.env_zenith = Vec3::from_array(eval_physical_sky([0.0, 1.0, 0.0], &plan.sky)) * inv_exp;
        self.storm = self.rain_intensity;
        self.cloud_cover = plan.sky.cloud_coverage.max(if self.rain_intensity > 0.05 {
            0.85
        } else {
            0.0
        });
    }
}

/// Bevy 0.20.1 `MaterialExtension` carrying runtime wetness parameters for solid materials.
#[derive(Asset, TypePath, AsBindGroup, Debug, Clone, Default)]
pub struct AshfoxWetExtension {
    /// Wetness and sky-miss parameters bound at `@group(3) @binding(100)`.
    #[uniform(100)]
    pub params: AshfoxWetParams,
}

impl MaterialExtension for AshfoxWetExtension {
    fn fragment_shader() -> ShaderRef {
        ShaderRef::Handle(WET_EXT_SHADER_HANDLE.clone())
    }
}

/// Public extended material alias bound to solid wettable world and prop meshes.
pub type AshfoxWetMaterial = ExtendedMaterial<StandardMaterial, AshfoxWetExtension>;

const WET_EXT_HEADER: &str = r#"
import bevy_pbr::render::{
    forward_io::{VertexOutput, FragmentOutput},
    mesh_view_bindings::view,
    pbr_fragment::pbr_input_from_standard_material,
    pbr_functions::{alpha_discard, apply_pbr_lighting, main_pass_post_lighting_processing},
    pbr_types::STANDARD_MATERIAL_FLAGS_UNLIT_BIT,
};

@group(3) @binding(100)
var<uniform> wet: AshfoxWetParams;
"#;

const WET_EXT_ENTRY: &str = r#"
@fragment
fn fragment(
    vertex_output: VertexOutput,
    @builtin(front_facing) is_front: bool,
) -> FragmentOutput {
    let in = vertex_output;
    var pbr_input = pbr_input_from_standard_material(in, is_front);
    pbr_input.material.base_color = alpha_discard(
        pbr_input.material.flags,
        pbr_input.material.alpha_cutoff,
        pbr_input.material.base_color,
    );
    let geom_n = normalize(in.world_normal);
    let wet_res = ashfox_eval_wet_surface(
        pbr_input.material.base_color.rgb,
        pbr_input.material.perceptual_roughness,
        pbr_input.material.metallic,
        pbr_input.material.clearcoat,
        pbr_input.material.clearcoat_perceptual_roughness,
        pbr_input.N,
        geom_n,
        in.world_position.xyz,
        0.5,
        wet,
    );
    pbr_input.material.base_color = vec4<f32>(wet_res.base_color, pbr_input.material.base_color.a);
    pbr_input.material.perceptual_roughness = wet_res.perceptual_roughness;
    pbr_input.material.clearcoat = wet_res.clearcoat;
    pbr_input.material.clearcoat_perceptual_roughness = wet_res.clearcoat_roughness;
    if (wet_res.film_cov > 0.001) {
        let f0 = mix(0.04, ASHFOX_WET_F0, wet_res.film_cov);
        let f0_blend = select(wet_res.film_cov * 0.5, wet_res.pool_mask, wet_res.pool_mask > 0.001);
        pbr_input.material.reflectance = mix(
            pbr_input.material.reflectance,
            vec3<f32>(sqrt(f0 / 0.16)),
            f0_blend,
        );
    }
    pbr_input.N = wet_res.normal;

    var out: FragmentOutput;
    if (pbr_input.material.flags & STANDARD_MATERIAL_FLAGS_UNLIT_BIT) == 0u {
        out.color = apply_pbr_lighting(pbr_input);
    } else {
        out.color = pbr_input.material.base_color;
    }
    if (wet_res.pool_mask > 0.001) {
        let v = normalize(view.world_position - in.world_position.xyz);
        let refl = reflect(-v, wet_res.normal);
        let sky_miss = ashfox_wet_storm_env_radiance(
            refl,
            wet.env_horizon,
            wet.env_zenith,
            wet.storm,
            wet.cloud_cover,
            wet.daylight,
            wet_res.perceptual_roughness,
        ) * view.exposure;
        let fr = clamp(wet_res.pool_mask * ashfox_wet_fresnel(max(dot(v, wet_res.normal), 0.0)), 0.0, 1.0);
        out.color = vec4<f32>(mix(out.color.rgb, sky_miss, fr), out.color.a);
    }
    out.color = main_pass_post_lighting_processing(pbr_input, out.color);
    return out;
}
"#;

/// Returns the canonical WGSL wet kernel plus the single-source `ashfox_night_storm_glow` helper.
pub fn build_wet_kernel_wgsl() -> String {
    let [hr, hg, hb] = NIGHT_STORM_GLOW_HORIZON;
    let [zr, zg, zb] = NIGHT_STORM_GLOW_ZENITH;
    format!(
        "fn ashfox_night_storm_glow(h: f32) -> vec3<f32> {{\n\
            let t = smoothstep(0.0, 0.45, max(h, 0.0));\n\
            return mix(vec3<f32>({hr}, {hg}, {hb}), vec3<f32>({zr}, {zg}, {zb}), t);\n\
        }}\n{WET_SHADER_WGSL}"
    )
}

/// Builds the Bevy 0.20.1 WESL shader asset wrapping `wet.wgsl` as the single kernel source.
pub fn build_wet_extension_shader() -> Shader {
    let source = format!(
        "{WET_EXT_HEADER}\n{}\n{WET_EXT_ENTRY}",
        build_wet_kernel_wgsl()
    );
    Shader::from_wesl(source, "ashfox://look/wet.wgsl")
}

/// Returns the canonical WGSL kernel source for PR #3672's reserved `streaming/src/terrain.rs` hook.
pub fn terrain_wet_hook_wgsl() -> &'static str {
    WET_SHADER_WGSL
}
