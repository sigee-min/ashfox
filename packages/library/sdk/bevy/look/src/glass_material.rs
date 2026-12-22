//! Bevy 0.20.1 `MaterialExtension` binding `glass.wgsl` onto window glass meshes.
//!
//! Uses `ExtendedMaterial<StandardMaterial, AshfoxGlassExtension>` wrapping the single
//! canonical dielectric glass kernels (`glass.wgsl`, IOR 1.5, zero unlit amber defaults).

use crate::atmosphere::eval_physical_sky;
use crate::materials::{GLASS_ROUGHNESS, GLASS_SHADER_WGSL};
use crate::{AshfoxLookPlan, LookStage};
use bevy::asset::{Asset, Handle, uuid_handle};
use bevy::material::AlphaMode;
use bevy::math::Vec3;
use bevy::pbr::{ExtendedMaterial, MaterialExtension, StandardMaterial};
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
    /// Authored linear HDR emissive radiance (strictly zero for `_unlit` windows).
    pub emissive_linear: Vec3,
    /// Perceptual dielectric glass roughness.
    pub roughness: f32,
    /// Linear horizon sky radiance (cd/m², scaled by daylight).
    pub sky_horizon: Vec3,
    /// Horizon daylight scalar in `[0, 1]`.
    pub daylight: f32,
    /// Linear zenith sky radiance (cd/m², scaled by daylight).
    pub sky_zenith: Vec3,
    /// Precipitation intensity in `[0, 1]`.
    pub rain_intensity: f32,
    /// Unit vector pointing toward the primary sun/moon.
    pub sun_dir: Vec3,
    /// Struct padding for 16-byte WGSL alignment.
    pub _pad0: f32,
    /// Linear sun/moon illuminance (lux).
    pub sun_color: Vec3,
    /// Struct padding for 16-byte WGSL alignment.
    pub _pad1: f32,
}

impl Default for AshfoxGlassParams {
    fn default() -> Self {
        Self {
            tint_linear: Vec3::new(0.88, 0.94, 0.98),
            thickness_m: 0.04,
            emissive_linear: Vec3::ZERO,
            roughness: GLASS_ROUGHNESS as f32,
            sky_horizon: Vec3::ZERO,
            daylight: 1.0,
            sky_zenith: Vec3::ZERO,
            rain_intensity: 0.0,
            sun_dir: Vec3::new(0.45, 0.78, -0.42).normalize(),
            _pad0: 0.0,
            sun_color: Vec3::ZERO,
            _pad1: 0.0,
        }
    }
}

impl AshfoxGlassParams {
    /// Updates live sky/sun reflection fields from `plan` and `rain_intensity`.
    pub fn apply_plan(&mut self, plan: &AshfoxLookPlan, rain_intensity: f32) {
        self.sun_dir = (-plan.sun.light_forward.as_vec3()).normalize_or(Vec3::Y);
        let [sr, sg, sb] = plan.sun.linear_rgb;
        self.sun_color = Vec3::new(sr, sg, sb) * plan.sun.illuminance_lux.max(0.0);
        self.daylight = match plan.stage {
            LookStage::Noon => 1.0,
            LookStage::GoldenHour => 0.55,
            LookStage::Dawn => 0.42,
            LookStage::Night => 0.0,
        };
        // Live physical sky radiance in the exact same linear scale as `aerial_agx.wgsl`.
        self.sky_horizon = Vec3::from_array(eval_physical_sky([0.0, 0.08, -1.0], &plan.sky));
        self.sky_zenith = Vec3::from_array(eval_physical_sky([0.0, 1.0, 0.0], &plan.sky));
        self.rain_intensity = rain_intensity.clamp(0.0, 1.0);
    }
}

/// Bevy 0.20.1 `MaterialExtension` carrying dielectric pane parameters.
#[derive(Asset, TypePath, AsBindGroup, Debug, Clone, Default)]
pub struct AshfoxGlassExtension {
    /// Glass pane and live sky parameters bound at `@group(3) @binding(100)`.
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

/// Public extended material alias bound to `world_window_glass*` and `world_window_distant*`.
pub type AshfoxGlassMaterial = ExtendedMaterial<StandardMaterial, AshfoxGlassExtension>;

const GLASS_EXT_HEADER: &str = r#"
import bevy_pbr::render::{
    forward_io::{VertexOutput, FragmentOutput},
    mesh_view_bindings::view,
    pbr_fragment::pbr_input_from_standard_material,
    pbr_functions::main_pass_post_lighting_processing,
};

struct AshfoxGlassUniform {
    tint_linear: vec3<f32>,
    thickness_m: f32,
    emissive_linear: vec3<f32>,
    roughness: f32,
    sky_horizon: vec3<f32>,
    daylight: f32,
    sky_zenith: vec3<f32>,
    rain_intensity: f32,
    sun_dir: vec3<f32>,
    _pad0: f32,
    sun_color: vec3<f32>,
    _pad1: f32,
}

@group(3) @binding(100)
var<uniform> glass: AshfoxGlassUniform;
"#;

const GLASS_EXT_ENTRY: &str = r#"
fn ashfox_glass_ggx(n: vec3<f32>, v: vec3<f32>, l: vec3<f32>, roughness: f32) -> f32 {
    let a = max(roughness * roughness, 0.002);
    let nl = dot(n, l);
    let nv = dot(n, v);
    let hv = v + l;
    let hh = dot(hv, hv);
    if (nl <= 0.0 || nv <= 0.0 || hh <= 0.000001) {
        return 0.0;
    }
    let nh = clamp(dot(n, hv) / sqrt(hh), 0.0, 1.0);
    let a2 = a * a;
    let d = nh * nh * (a2 - 1.0) + 1.0;
    let k = a * 0.5;
    let vis = 0.25 / ((min(nl, 1.0) * (1.0 - k) + k) * (max(min(nv, 1.0), 0.0001) * (1.0 - k) + k));
    return a2 / (3.14159265 * d * d) * vis * min(nl, 1.0);
}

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
    let r = reflect(-v, n);
    let ry = max(r.y, 0.0);
    let sky_base = mix(glass.sky_horizon, glass.sky_zenith, pow(ry, 0.55));
    let sky_lum = dot(sky_base, vec3<f32>(0.2126, 0.7152, 0.0722));
    let sky_refl = mix(sky_base, vec3<f32>(sky_lum), clamp(glass.rain_intensity, 0.0, 1.0) * 0.8);
    let l = normalize(glass.sun_dir);
    let sun_irrad = glass.sun_color * (1.0 / 3.14159265);
    let glint = sun_irrad * ashfox_glass_ggx(n, v, l, max(glass.roughness, ASHFOX_GLASS_ROUGHNESS)) * view.exposure;
    // `sky_refl` is already in post-exposure linear units matching `aerial_agx.wgsl`; emissive is HDR-independent.
    let refl = sky_refl + glint;
    let em = max(glass.emissive_linear, vec3<f32>(0.0));
    // Real 3D interior geometry renders behind the premultiplied glass pane (`dst * (1 - alpha)`).
    let interior = vec3<f32>(0.0);
    let resolved = ashfox_glass_resolve(
        interior,
        refl,
        em,
        glass.tint_linear,
        glass.thickness_m,
        cos_theta,
    );
    var out: FragmentOutput;
    out.color = main_pass_post_lighting_processing(pbr_input, resolved);
    return out;
}
"#;

/// Builds the Bevy 0.20.1 WESL shader asset wrapping `glass.wgsl` as the single kernel source.
pub fn build_glass_extension_shader() -> Shader {
    let source = format!("{GLASS_EXT_HEADER}\n{GLASS_SHADER_WGSL}\n{GLASS_EXT_ENTRY}");
    Shader::from_wesl(source, "ashfox://look/glass.wgsl")
}
