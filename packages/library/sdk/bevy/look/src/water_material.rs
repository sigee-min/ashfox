//! Bevy 0.20.1 `MaterialExtension` binding `water.wgsl` onto exported water meshes.
//!
//! Uses `ExtendedMaterial<StandardMaterial, AshfoxWaterExtension>` with analytic multiscale
//! ripples (zero legacy normal-map texture), IOR-1.333 Fresnel (grazing limit 1.0), and
//! Beer-Lambert optical absorption driven by [`AshfoxLookPlan`].

use crate::atmosphere::eval_physical_sky;
use crate::materials::WATER_SHADER_WGSL;
use crate::{AshfoxLookPlan, AshfoxWaterBody, LookStage};
use bevy::asset::{Asset, Handle, uuid_handle};
use bevy::material::AlphaMode;
use bevy::math::{Vec2, Vec3};
use bevy::mesh::MeshVertexBufferLayoutRef;
use bevy::pbr::{
    ExtendedMaterial, MaterialExtension, MaterialExtensionKey, MaterialExtensionPipeline,
    StandardMaterial,
};
use bevy::reflect::TypePath;
use bevy::render::render_resource::{
    AsBindGroup, BlendComponent, BlendFactor, BlendOperation, BlendState, RenderPipelineDescriptor,
    ShaderType, SpecializedMeshPipelineError,
};
use bevy::shader::{Shader, ShaderRef};

/// Fixed internal handle for the Bevy `MaterialExtension` shader built from `water.wgsl`.
pub const WATER_EXT_SHADER_HANDLE: Handle<Shader> =
    uuid_handle!("8c1e74f2-5b0d-4a39-9e62-7d3c1a40f812");

const DEFAULT_FLOW: Vec2 = Vec2::new(0.45, 0.18);

/// 16-byte-aligned uniform block matching `struct AshfoxWaterParams` in `water.wgsl`.
#[derive(Clone, Copy, Debug, PartialEq, ShaderType)]
pub struct AshfoxWaterParams {
    /// Per-channel deep-water Beer-Lambert extinction (`m⁻¹`).
    pub extinction_rgb: Vec3,
    /// Animation time in seconds.
    pub time: f32,
    /// Per-channel near-shore Beer-Lambert extinction (`m⁻¹`).
    pub shore_extinction_rgb: Vec3,
    /// Wave slope scale multiplier.
    pub wave_height: f32,
    /// Linear single-scatter albedo of the body.
    pub scatter_albedo: Vec3,
    /// Wave choppiness control.
    pub choppiness: f32,
    /// Perceptual GGX roughness.
    pub roughness: f32,
    /// Surface flow direction and speed (`m/s`).
    pub flow: Vec2,
    /// Daylight scalar in `[0, 1]`.
    pub daylight: f32,
    /// Precipitation intensity in `[0, 1]`.
    pub rain_intensity: f32,
    /// Unit vector pointing toward the primary sun/moon.
    pub sun_dir: Vec3,
    /// Struct padding for 16-byte WGSL alignment.
    pub _pad0: f32,
    /// Linear sun/moon color irradiance multiplier.
    pub sun_color: Vec3,
    /// Struct padding for 16-byte WGSL alignment.
    pub _pad1: f32,
    /// Linear zenith sky color used for analytic reflection.
    pub sky_color: Vec3,
    /// Struct padding for 16-byte WGSL alignment.
    pub _pad2: f32,
    /// Linear horizon color used for analytic reflection.
    pub horizon_color: Vec3,
    /// Struct padding for 16-byte WGSL alignment.
    pub _pad3: f32,
}

impl Default for AshfoxWaterParams {
    fn default() -> Self {
        let mut params = Self {
            extinction_rgb: Vec3::ZERO,
            time: 0.0,
            shore_extinction_rgb: Vec3::ZERO,
            wave_height: 1.0,
            scatter_albedo: Vec3::ZERO,
            choppiness: 0.35,
            roughness: 0.06,
            flow: DEFAULT_FLOW,
            daylight: 1.0,
            rain_intensity: 0.0,
            sun_dir: Vec3::new(0.45, 0.78, -0.42).normalize(),
            _pad0: 0.0,
            sun_color: Vec3::new(1.0, 0.96, 0.88),
            _pad1: 0.0,
            sky_color: Vec3::new(0.11, 0.29, 0.65),
            _pad2: 0.0,
            horizon_color: Vec3::new(0.56, 0.73, 0.91),
            _pad3: 0.0,
        };
        params.apply_body(&AshfoxWaterBody::default());
        params
    }
}

impl AshfoxWaterParams {
    /// Takes the authored optics of the water body this material draws.
    pub fn apply_body(&mut self, body: &AshfoxWaterBody) {
        self.extinction_rgb = Vec3::from_array(body.extinction_per_meter);
        self.shore_extinction_rgb = Vec3::from_array(body.shore_extinction_per_meter);
        self.scatter_albedo = Vec3::from_array(body.scatter_albedo);
    }

    /// Updates optical lighting fields from the active [`AshfoxLookPlan`] and runtime rain intensity.
    pub fn apply_plan(&mut self, plan: &AshfoxLookPlan, time_s: f32, rain_intensity: f32) {
        self.time = time_s;
        let to_sun = (-plan.sun.light_forward.as_vec3()).normalize_or(Vec3::Y);
        self.sun_dir = to_sun;
        let [sr, sg, sb] = plan.sun.linear_rgb;
        self.daylight = match plan.stage {
            LookStage::Noon => 1.0,
            LookStage::GoldenHour => 0.55,
            LookStage::Dawn => 0.42,
            LookStage::Night => 0.0,
        };
        // Sun color in physical lux (shader multiplies by view.exposure); sky colors in post-exposure
        // linear units matching `aerial_agx.wgsl` directly.
        let sun_lux = plan.sun.illuminance_lux.max(0.0);
        self.sun_color = Vec3::new(sr, sg, sb) * sun_lux;
        self.horizon_color = Vec3::from_array(eval_physical_sky([0.0, 0.08, -1.0], &plan.sky));
        self.sky_color = Vec3::from_array(eval_physical_sky([0.0, 1.0, 0.0], &plan.sky));
        self.rain_intensity = rain_intensity.clamp(0.0, 1.0);
    }
}

/// Bevy 0.20.1 `MaterialExtension` carrying analytic Ashfox water uniforms.
#[derive(Asset, TypePath, AsBindGroup, Debug, Clone, Default)]
#[bind_group_data(bool)]
pub struct AshfoxWaterExtension {
    /// Analytic water parameters bound at `@group(3) @binding(100)`.
    #[uniform(100)]
    pub params: AshfoxWaterParams,
    /// The device has `DUAL_SOURCE_BLENDING`: the bed is attenuated per colour channel.
    pub dual_source_blending: bool,
}

impl From<&AshfoxWaterExtension> for bool {
    fn from(water: &AshfoxWaterExtension) -> Self {
        water.dual_source_blending
    }
}

impl MaterialExtension for AshfoxWaterExtension {
    fn fragment_shader() -> ShaderRef {
        ShaderRef::Handle(WATER_EXT_SHADER_HANDLE.clone())
    }

    fn alpha_mode() -> Option<AlphaMode> {
        Some(AlphaMode::Blend)
    }

    /// Blends `light + bed * transmittance`. The transmittance is the second blend source;
    /// without one, a single alpha carries it, as in Bevy's atmosphere.
    fn specialize(
        _pipeline: &MaterialExtensionPipeline,
        descriptor: &mut RenderPipelineDescriptor,
        _layout: &MeshVertexBufferLayoutRef,
        key: MaterialExtensionKey<Self>,
    ) -> Result<(), SpecializedMeshPipelineError> {
        let fragment = descriptor.fragment.as_mut();
        let Some(fragment) = fragment.filter(|f| f.shader == WATER_EXT_SHADER_HANDLE) else {
            return Ok(());
        };
        let bed_factor = if key.bind_group_data {
            fragment.shader_defs.push("DUAL_SOURCE_BLENDING".into());
            BlendFactor::Src1
        } else {
            BlendFactor::OneMinusSrcAlpha
        };
        let add = |src_factor, dst_factor| BlendComponent {
            src_factor,
            dst_factor,
            operation: BlendOperation::Add,
        };
        for target in fragment.targets.iter_mut().flatten() {
            target.blend = Some(BlendState {
                color: add(BlendFactor::One, bed_factor),
                alpha: add(BlendFactor::Zero, BlendFactor::One),
            });
        }
        Ok(())
    }
}

/// Public extended material alias bound to `world_water` and `world_water_cascade` meshes.
pub type AshfoxWaterMaterial = ExtendedMaterial<StandardMaterial, AshfoxWaterExtension>;

const WATER_EXT_HEADER: &str = r#"
import bevy_pbr::render::{
    forward_io::VertexOutput,
    mesh_view_bindings::view,
    pbr_fragment::pbr_input_from_standard_material,
    pbr_functions::main_pass_post_lighting_processing,
    view_transformations::depth_ndc_to_view_z,
};
import bevy_pbr::prepass::utils::prepass_depth;

@if(DUAL_SOURCE_BLENDING)
enable dual_source_blending;

struct AshfoxWaterOutput {
    @if(DUAL_SOURCE_BLENDING)
    @location(0) @blend_src(0) color: vec4<f32>,
    @if(DUAL_SOURCE_BLENDING)
    @location(0) @blend_src(1) transmittance: vec4<f32>,
    @else
    @location(0) color: vec4<f32>,
}

@group(3) @binding(100)
var<uniform> water: AshfoxWaterParams;
"#;

const WATER_EXT_ENTRY: &str = r#"
fn ashfox_water_ggx(n: vec3<f32>, v: vec3<f32>, l: vec3<f32>, roughness: f32) -> f32 {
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
) -> AshfoxWaterOutput {
    let in = vertex_output;
    var pbr_input = pbr_input_from_standard_material(in, is_front);
    let world_p = in.world_position.xz;
    let footprint = clamp(max(length(dpdx(world_p)), length(dpdy(world_p))), 0.0, 4.0);
    let slope_amp = 0.065 * water.wave_height * max(water.choppiness / 0.35, 0.0);
    let rip = ashfox_eval_world_ripple_normal(world_p, water.flow, water.time, slope_amp, footprint);
    let geom_n = normalize(in.world_normal);
    var n = rip.xyz;
    if (abs(geom_n.y) < 0.95) {
        n = normalize(geom_n + vec3<f32>(rip.x, 0.0, rip.z) * 0.6);
    }
    let v = normalize(view.world_position - in.world_position.xyz);
    let cos_theta = max(dot(n, v), 0.0);
    let fresnel = ashfox_water_fresnel(cos_theta);
    let r = reflect(-v, n);
    let ry = max(r.y, 0.0);
    let refl_sky = mix(water.horizon_color, water.sky_color, pow(ry, 0.55));
    let l = normalize(water.sun_dir);
    let rain_overcast = clamp(water.rain_intensity * 0.55, 0.0, 0.65);
    let sun_irrad = (water.sun_color * (1.0 / 3.14159265)) * view.exposure * (ashfox_water_smoothstep(-0.04, 0.25, l.y) * (1.0 - rain_overcast * 0.65));
    let sky_irrad = mix(water.horizon_color, water.sky_color, 0.5) * (1.0 - rain_overcast * 0.35);

    var vert_depth_m = 6.0;
    var view_path_m = vert_depth_m / max(abs(v.y), 0.12);
    @if(DEPTH_PREPASS) {
        let raw_bed_d = prepass_depth(in.position, 0u);
        if (raw_bed_d > 0.00001) {
            let bed_z = -depth_ndc_to_view_z(raw_bed_d);
            let surf_z = -depth_ndc_to_view_z(in.position.z);
            view_path_m = max(bed_z - surf_z, 0.0);
            vert_depth_m = view_path_m * max(abs(v.y), 0.08);
        }
    }
    let sun_path_m = vert_depth_m / max(abs(l.y), 0.18);
    let deep_t = ashfox_water_smoothstep(0.35, 3.2, vert_depth_m);
    let ext = mix(water.shore_extinction_rgb, water.extinction_rgb, deep_t);
    let transmit = ashfox_water_transmittance(ext, view_path_m, sun_path_m);
    let body = ashfox_water_body(vec3<f32>(0.0), water.scatter_albedo, sun_irrad * max(l.y, 0.0), sky_irrad, transmit);
    let rough = clamp(sqrt(water.roughness * water.roughness + rip.w), 0.02, 1.0);
    let sun_glint = sun_irrad * (ashfox_water_ggx(n, v, l, rough) * fresnel);
    // Colour = in-scatter + reflection + bed * transmittance; the blend multiplies the bed.
    // `refl_sky`, `body`, and `sun_glint` are already in post-exposure linear units.
    let light = refl_sky * fresnel + body * (1.0 - fresnel) + sun_glint;
    let bed = transmit * (1.0 - fresnel);
    var out: AshfoxWaterOutput;
    @if(DUAL_SOURCE_BLENDING) {
        out.color = main_pass_post_lighting_processing(pbr_input, vec4<f32>(light, 1.0));
        out.transmittance = vec4<f32>(bed, 1.0);
    }
    @else {
        // One alpha carries the bed, so it keeps the bed's transmitted luminance (Rec. 709).
        let alpha = 1.0 - dot(bed, vec3<f32>(0.2126, 0.7152, 0.0722));
        out.color = main_pass_post_lighting_processing(pbr_input, vec4<f32>(light, alpha));
    }
    return out;
}
"#;

/// Builds the Bevy 0.20.1 WESL shader asset wrapping `water.wgsl` as the single source of kernels.
pub fn build_water_extension_shader() -> Shader {
    let source = format!("{WATER_EXT_HEADER}\n{WATER_SHADER_WGSL}\n{WATER_EXT_ENTRY}");
    Shader::from_wesl(source, "ashfox://look/water.wgsl")
}
