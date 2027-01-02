//! Bevy 0.20.1 `MaterialExtension` binding runtime wetness, Lekner-Dorf darkening,
//! flattened rain-film normals, and macro puddles onto solid PBR meshes.

use crate::AshfoxLookPlan;
use crate::materials::WET_SHADER_WGSL;
use bevy::asset::{Asset, Handle, uuid_handle};
use bevy::ecs::resource::Resource;
use bevy::image::Image;
use bevy::math::Vec3;
use bevy::mesh::{Mesh, MeshAttributeCompressionFlags, MeshVertexBufferLayoutRef};
use bevy::pbr::{
    ExtendedMaterial, MaterialExtension, MaterialExtensionKey, MaterialExtensionPipeline,
    StandardMaterial,
};
use bevy::reflect::TypePath;
use bevy::render::render_resource::{
    AsBindGroup, RenderPipelineDescriptor, ShaderType, SpecializedMeshPipelineError,
};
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
    /// Raindrop ripple frequency in Hz.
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
    /// A runtime resource, when supplied, overrides every authored value including zero.
    pub fn from_plan(plan: &AshfoxLookPlan) -> Self {
        plan.weather.as_ref().map_or_else(Self::default, |w| Self {
            rain_intensity: w.rain as f32,
            surface_wetness: w.wetness as f32,
            puddle_coverage: w.puddle_level as f32,
            ripple_rate: w.ripple_rate as f32,
        })
    }
}

/// 16-byte-aligned uniform block matching `struct AshfoxWetParams` in `wet.wgsl`.
#[derive(Clone, Copy, Debug, PartialEq, ShaderType)]
pub struct AshfoxWetParams {
    /// Tile side, block metres, directory entries and number of levels.
    pub shore_grid: bevy::math::Vec4,
    /// Floating origin in metres and the view clock epoch.
    pub shore_origin: bevy::math::Vec4,
    /// Receiver extent in metres relative to the floating origin.
    pub shore_bounds: bevy::math::Vec4,
    /// Global surface wetness in `[0, 1]`.
    pub surface_wetness: f32,
    /// Precipitation intensity in `[0, 1]`.
    pub rain_intensity: f32,
    /// Macro puddle coverage factor in `[0, 1]`.
    pub puddle_coverage: f32,
    /// Ripple phase in cycles.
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
    /// Fraction of vertical rain retained.
    pub wall_coating: f32,
    /// Patch wavelength, threshold, darkening and wet roughness floor.
    pub response: bevy::math::Vec4,
    /// Cloud deck coverage in `[0, 1]`.
    pub cloud_cover: f32,
    /// Rain impact frequency in Hz.
    pub ripple_rate: f32,
}

impl Default for AshfoxWetParams {
    fn default() -> Self {
        Self {
            shore_grid: Default::default(),
            shore_origin: Default::default(),
            shore_bounds: Default::default(),
            surface_wetness: 0.0,
            rain_intensity: 0.0,
            puddle_coverage: 0.0,
            ripple_time: 0.0,
            env_horizon: Vec3::ZERO,
            daylight: 1.0,
            env_zenith: Vec3::ZERO,
            storm: 0.0,
            porosity: 0.42,
            wall_coating: 0.48,
            response: bevy::math::Vec4::new(0., 0., 1., 0.04),
            cloud_cover: 0.0,
            ripple_rate: 0.0,
        }
    }
}

impl AshfoxWetParams {
    /// Updates runtime wetness and live sky-miss radiance from `plan` and `wet`.
    pub fn apply_state(&mut self, plan: &AshfoxLookPlan, wet: AshfoxWetnessState, time_s: f32) {
        self.surface_wetness = wet.surface_wetness.clamp(0.0, 1.0);
        self.rain_intensity = wet.rain_intensity.clamp(0.0, 1.0);
        self.puddle_coverage = wet.puddle_coverage.clamp(0.0, 1.0);
        self.ripple_rate = wet.ripple_rate;
        self.ripple_time = time_s * self.ripple_rate;
        self.daylight = plan.sky.daylight;
        [self.env_horizon, self.env_zenith] = plan.sky_reflection.map(Vec3::from_array);
        self.storm = self.rain_intensity;
        self.cloud_cover = plan.sky.cloud_coverage;
    }
}

/// Bevy 0.20.1 `MaterialExtension` carrying runtime wetness parameters for solid materials.
#[derive(Asset, TypePath, AsBindGroup, Debug, Clone, Default)]
#[bind_group_data(AshfoxWetKey)]
pub struct AshfoxWetExtension {
    /// Visible regional water pages shared with the ground.
    #[texture(116, filterable = false, visibility(fragment))]
    pub shore: Option<Handle<Image>>,
    /// Unscaled wind amplitude for standalone foliage.
    pub sway_amplitude: f32,
    /// Four logical slice addresses per uniform row.
    #[uniform(112)]
    pub physical: crate::layers::LayerMap,
    /// Wetness and sky-miss parameters bound at `@group(3) @binding(100)`.
    #[uniform(100)]
    pub params: AshfoxWetParams,
    /// Tile arrays of regional archetypes; a vertex names its layer in the alpha of its colour.
    #[texture(101, dimension = "2d_array")]
    #[sampler(102)]
    pub layer_base: Option<Handle<Image>>,
    /// Occlusion, roughness, metal and height of each layer.
    #[texture(103, dimension = "2d_array")]
    #[sampler(110)]
    pub layer_mr: Option<Handle<Image>>,
    /// Tangent normals of each layer.
    #[texture(104, dimension = "2d_array")]
    pub layer_normal: Option<Handle<Image>>,
    /// What the arrays are.
    #[uniform(105)]
    pub layers: AshfoxLayerParams,
    /// Shared world-space room records, read by integer address without a sampler.
    #[texture(106, filterable = false, visibility(fragment))]
    pub rooms: Option<Handle<Image>>,
    /// Entry id and chart of each atlas texel of a model with colour channels.
    #[texture(113, filterable = false, visibility(fragment))]
    pub channel_index: Option<Handle<Image>>,
    /// The authored atlas, for the fixed texels of a minified footprint.
    #[texture(114, filterable = false, visibility(fragment))]
    pub channel_atlas: Option<Handle<Image>>,
    /// One row of colours per instance; row 0 holds the defaults.
    #[texture(115, filterable = false, visibility(fragment))]
    pub channel_rows: Option<Handle<Image>>,
    /// Whether vertex alpha names the entry, as on a far tier.
    pub channel_entries: bool,
}

/// What a material knows of the arrays it samples.
#[derive(ShaderType, Debug, Clone, Copy, Default)]
pub struct AshfoxLayerParams {
    /// TEXCOORD_0 times this counts blocks; 0 where the material samples no array.
    pub uv_scale: f32,
    /// Layers from here on give off.
    pub glow_from: u32,
    /// Gain of what they give off, by the stage.
    pub glow_gain: f32,
    /// End of the resident light records.
    pub room_end: u32,
    /// Per-layer surface response.
    pub surfaces: crate::layers::SurfaceTable,
    /// Linear emission-only gain. Zero for ordinary materials.
    pub emission_gain: f32,
    /// Wind amplitude, frequency, backlight power and transmission multiplier.
    pub flora: bevy::math::Vec4,
}

impl MaterialExtension for AshfoxWetExtension {
    fn fragment_shader() -> ShaderRef {
        ShaderRef::Handle(WET_EXT_SHADER_HANDLE.clone())
    }
    fn specialize(
        _pipeline: &MaterialExtensionPipeline,
        descriptor: &mut RenderPipelineDescriptor,
        layout: &MeshVertexBufferLayoutRef,
        key: MaterialExtensionKey<Self>,
    ) -> Result<(), SpecializedMeshPipelineError> {
        if key.bind_group_data.sway && layout.0.contains(Mesh::ATTRIBUTE_UV_1) {
            descriptor.vertex.shader = FLORA_VERTEX;
        }
        let Some(fragment) = &mut descriptor.fragment else {
            return Ok(());
        };
        let bound = key.bind_group_data;
        for (on, def) in [
            (bound.channels, "ASHFOX_CHANNELS"),
            (bound.channel_index, "ASHFOX_CHANNEL_INDEX"),
            (bound.channel_entries, "ASHFOX_CHANNEL_ENTRIES"),
        ] {
            if on {
                fragment.shader_defs.push(def.into());
            }
        }
        let defs = &mut descriptor.vertex.shader_defs;
        let discard = fragment.shader_defs.contains(&"MAY_DISCARD".into());
        if !defs.contains(&"PREPASS_PIPELINE".into()) {
            // Opaque leaves pass light on as well: a crown's closed wall has no cutout.
            if key.bind_group_data.cutout {
                fragment
                    .shader_defs
                    .push("STANDARD_MATERIAL_DIFFUSE_TRANSMISSION".into());
            }
        } else if !defs.contains(&"DEFERRED_PREPASS".into())
            && (discard || key.bind_group_data.cutout)
        {
            fragment.shader = WET_PREPASS_SHADER_HANDLE;
            // Even depth-only passes need the tangent frame for relief UVs. Packed
            // vertices supply it in their own shader, ordinary meshes use Bevy's slots.
            let basis = "NORMAL_PREPASS_OR_DEFERRED_PREPASS";
            if discard && !defs.contains(&basis.into()) {
                defs.push(basis.into());
                fragment.shader_defs.push(basis.into());
                let compression = layout.0.get_attribute_compression();
                for (attr, slot, flag, compressed) in [
                    (
                        Mesh::ATTRIBUTE_NORMAL,
                        3,
                        "VERTEX_NORMALS",
                        MeshAttributeCompressionFlags::COMPRESS_NORMAL,
                    ),
                    (
                        Mesh::ATTRIBUTE_TANGENT,
                        4,
                        "VERTEX_TANGENTS",
                        MeshAttributeCompressionFlags::COMPRESS_TANGENT,
                    ),
                ] {
                    if layout.0.contains(attr) {
                        let extra = layout.0.get_layout(&[attr.at_shader_location(slot)])?;
                        descriptor.vertex.buffers[0]
                            .attributes
                            .extend(extra.attributes);
                        defs.push(flag.into());
                        fragment.shader_defs.push(flag.into());
                        if compression.contains(compressed) {
                            defs.push(format!("{flag}_COMPRESSED").into());
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

/// What of the extension picks a pipeline.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct AshfoxWetKey {
    cutout: bool,
    sway: bool,
    channels: bool,
    channel_index: bool,
    channel_entries: bool,
}

impl From<&AshfoxWetExtension> for AshfoxWetKey {
    fn from(extension: &AshfoxWetExtension) -> Self {
        Self {
            sway: extension.layers.flora.x > 0.,
            channels: extension.channel_rows.is_some(),
            channel_index: extension.channel_index.is_some(),
            channel_entries: extension.channel_entries,
            cutout: extension.layers.uv_scale > 0.0 || extension.layers.emission_gain > 0.0,
        }
    }
}

/// Depth, normal, motion and shadow passes for wet cutouts.
pub const WET_PREPASS_SHADER_HANDLE: Handle<Shader> =
    uuid_handle!("7b1e5c02-9a4d-4d2f-8c11-2f6a9d3b7e55");

/// Builds the prepass shader of the wet material.
pub fn build_wet_prepass_shader() -> Shader {
    Shader::from_wesl(wet_prepass_source(""), "ashfox://look/wet_prepass.wgsl")
}

pub(crate) fn wet_prepass_source(before_sample: &str) -> String {
    WET_PREPASS_SOURCE
        .replace("{BEFORE_SAMPLE}", before_sample)
        .replace("{LAYERS}", &wet_layers())
}

fn wet_layers() -> String {
    format!(
        "{LAYER_UNIFORM}\n{LAYER_BINDINGS}\n{MASK_COVERAGE}\n{}\n{LAYER_SAMPLE}",
        build_wet_kernel_wgsl()
    )
}

// SurfaceTable signs the native period for foliage. An unbound layer has no scale.
const PATTERN_SCALE: &str = r#"
@group(3) @binding(112) var<uniform> physical: array<vec4<u32>, 64>;
fn physical_layer(logical: u32) -> u32 {
    return physical[logical / 4u][logical % 4u];
}

fn pattern_uv_scale(uv_scale: f32, traits: vec4<f32>) -> f32 {
    let scale = abs(traits.w);
    return uv_scale * select(scale, 1.0, scale == 0.0);
}
"#;

const LAYER_UNIFORM: &str = r#"
struct AshfoxLayerParams {
    uv_scale: f32,
    glow_from: u32,
    glow_gain: f32,
    room_end: u32,
    surfaces: array<vec4<f32>, 765>,
    emission_gain: f32,
    flora: vec4<f32>,
}

@group(3) @binding(105) var<uniform> layers: AshfoxLayerParams;
"#;

const LAYER_BINDINGS: &str = r#"
@group(3) @binding(101) var layer_base: texture_2d_array<f32>;
@group(3) @binding(102) var layer_sampler: sampler;
@group(3) @binding(103) var layer_mr: texture_2d_array<f32>;
@group(3) @binding(110) var surface_sampler: sampler;
@group(3) @binding(104) var layer_normal: texture_2d_array<f32>;

// One shared texture per look. A room starts with its clear bounds and the
// offsets of the next room, its openings and its lamps, in texels.
@group(3) @binding(106) var room_records: texture_2d<f32>;

fn record_at(i: u32) -> vec4<f32> {
    return textureLoad(room_records, vec2<u32>(i % 256u, i / 256u), 0);
}

fn fixture_state(tag: u32, uv: vec2<f32>) -> f32 {
    @if(ASHFOX_VOXEL_PAGES) {
        return uv.x;
    } @elif(ASHFOX_INSTANCE_FACTORS) {
        let code = (u32(round(uv.y)) >> 14u) & 3u;
        return select(f32(code), -1.0, code == 2u);
    } @else {
    let emitter = uv.x;
    if tag < layers.room_end || tag == 0u || (tag >> 31u) != 0u || emitter <= 0.5 { return 0.0; }
    let slot = u32(round(emitter)) - 1u;
    return record_at(tag + slot/4u)[slot%4u];
    }
}

fn surface_emission(state: f32, color: vec3<f32>, gain: f32) -> vec3<f32> {
    return color * select(0.0, gain, state >= 0.0);
}
"#;

// Binary coverage includes equality. Discard in the fragment, before writing depth or colour.
pub(crate) const MASK_COVERAGE: &str = r#"
fn mask_coverage(alpha: f32, cutoff: f32) -> f32 {
    return step(cutoff, alpha);
}
"#;

const LAYER_SAMPLE: &str = r#"
@if(ASHFOX_INSTANCE_FACTORS)
@group(3) @binding(107) var<storage, read> instance_factors: array<vec4<f32>>;

@if(ASHFOX_INSTANCE_FACTORS)
fn factor_index(uv: vec2<f32>) -> u32 {
    let high = u32(round(uv.y)) & 16383u;
    return ((u32(round(uv.x)) & 4095u) + (high << 12u)) * 4u;
}

struct LayerSample {
    layer: u32,
    slice: u32,
    uv: vec2<f32>,
    dx: vec2<f32>,
    dy: vec2<f32>,
    frame: mat3x3<f32>,
    base: vec4<f32>,
}

fn layer_opacity(in: VertexOutput) -> f32 {
    // Blended shadows use texture alpha alone, while the colour draw keeps instance opacity.
    @if(PREPASS_PIPELINE)
    if !is_mask() { return 1.0; }
    @if(ASHFOX_INSTANCE_FACTORS)
    return instance_factors[factor_index(in.uv_b) + 1u].y;
    @elif(MAY_DISCARD)
    return material.base_color.a;
    @else
    return 1.0;
}

@if(VERTEX_UVS_A && VERTEX_COLORS && VERTEX_TANGENTS && (!PREPASS_PIPELINE || MAY_DISCARD))
fn sample_layer(in: VertexOutput) -> LayerSample {
    // COLOR_0.a is an address, never opacity. Keep the footprint before relief.
    let layer = u32(in.color.a * 255.0 + 0.5);
    let slice = physical_layer(layer);
    let st = in.uv * pattern_uv_scale(layers.uv_scale, layers.surfaces[layer * 3u + 2u]);
    let dx = dpdx(st);
    let dy = dpdy(st);
    let wn = normalize(in.world_normal);
    let t = normalize(in.world_tangent.xyz);
    let b = cross(wn, t) * in.world_tangent.w;
    let eye = view.world_position - in.world_position.xyz;
    let ray = vec3(dot(eye, t), dot(eye, b), dot(eye, wn));
    let uv = ashfox_relief_uv(layer_mr, surface_sampler, slice, st, dx, dy, ray, layers.surfaces[layer * 3u]);
    var base = textureSampleGrad(layer_base, layer_sampler, uv, slice, dx, dy);
    base.a *= layer_opacity(in);
    return LayerSample(layer, slice, uv, dx, dy, mat3x3(t, b, wn), base);
}
"#;

const WET_PREPASS_SOURCE: &str = r#"
import bevy_pbr::prepass::io::VertexOutput;
@if(VISIBILITY_RANGE_DITHER)
import bevy_pbr::render::pbr_functions::visibility_range_dither;
import bevy_pbr::render::{
    mesh_functions::get_tag, mesh_view_bindings::view,
    pbr_fragment::pbr_input_from_standard_material,
    pbr_prepass_functions::prepass_sample_color_and_alpha_discard, pbr_types,
};
@if(PREPASS_FRAGMENT)
import bevy_pbr::prepass::io::FragmentOutput;
@if(MOTION_VECTOR_PREPASS)
import bevy_pbr::render::pbr_prepass_functions::calculate_motion_vector;
import bevy_pbr::render::pbr_bindings::material;
{LAYERS}
fn is_mask() -> bool {
    return (material.flags & pbr_types::STANDARD_MATERIAL_FLAGS_ALPHA_MODE_RESERVED_BITS)
        == pbr_types::STANDARD_MATERIAL_FLAGS_ALPHA_MODE_MASK;
}

@if(MAY_DISCARD)
fn depth_alpha(in: VertexOutput) -> f32 {
    @if(VERTEX_UVS_A && VERTEX_COLORS && VERTEX_TANGENTS) {
        if layers.uv_scale > 0.0 { return sample_layer(in).base.a; }
    }
    return pbr_input_from_standard_material(in, true).material.base_color.a;
}

fn cut(input: VertexOutput) {
    @if(VISIBILITY_RANGE_DITHER)
    visibility_range_dither(input.position, input.visibility_range_dither);
    var in = input;
    // A channel entry sits in vertex alpha; the cutoff must not read it as coverage.
    @if(ASHFOX_CHANNEL_ENTRIES && VERTEX_COLORS) { in.color.a = 1.0; }{BEFORE_SAMPLE}
    @if(MAY_DISCARD) {
        if layers.uv_scale == 0.0 && !is_mask() {
            prepass_sample_color_and_alpha_discard(in);
        } else if mask_coverage(depth_alpha(in), material.alpha_cutoff) == 0.0 { discard; }
    }
    @if(VERTEX_UVS_B) {
        if layers.emission_gain > 0.0 && fixture_state(get_tag(in.instance_index), in.uv_b) < 0.0 { discard; }
    }
}

@if(PREPASS_FRAGMENT)
@fragment
fn fragment(in: VertexOutput, @builtin(front_facing) is_front: bool) -> FragmentOutput {
    cut(in);
    var out: FragmentOutput;
    @if(UNCLIPPED_DEPTH_ORTHO_EMULATION)
    out.frag_depth = in.unclipped_depth;
    @if(NORMAL_PREPASS) {
        let normal = select(-in.world_normal, in.world_normal, is_front);
        out.normal = vec4<f32>(normalize(normal) * 0.5 + vec3<f32>(0.5), 1.0);
    }
    @if(MOTION_VECTOR_PREPASS)
    out.motion_vector = calculate_motion_vector(in.world_position, in.previous_world_position);
    return out;
}

@if(!PREPASS_FRAGMENT)
@fragment
fn fragment(in: VertexOutput) {
    cut(in);
}
"#;

/// Public extended material alias bound to solid wettable world and prop meshes.
pub type AshfoxWetMaterial = ExtendedMaterial<StandardMaterial, AshfoxWetExtension>;

const WET_EXT_HEADER: &str = r#"
@if(VISIBILITY_RANGE_DITHER)
import bevy_pbr::render::pbr_functions::visibility_range_dither;
import bevy_pbr::render::{
    forward_io::{VertexOutput, FragmentOutput},
    mesh_functions::get_tag,
    mesh_view_bindings::{view, lights, globals},
    mesh_view_types::DIRECTIONAL_LIGHT_FLAGS_SHADOWS_ENABLED_BIT,
    mesh_types::MESH_FLAGS_SHADOW_RECEIVER_BIT,
    pbr_lighting as lighting,
    shadows,
    pbr_types::PbrInput,
    pbr_bindings::material,
    pbr_functions::{calculate_diffuse_color,calculate_F0_dielectric},
    pbr_fragment::pbr_input_from_standard_material,
    pbr_functions::{alpha_discard, apply_pbr_lighting, main_pass_post_lighting_processing},
    pbr_types::STANDARD_MATERIAL_FLAGS_UNLIT_BIT,
};

@group(3) @binding(100)
var<uniform> wet: AshfoxWetParams;

"#;

// The index image is data: never filtered. A minified footprint resolves up to 4 x 4 texels in
// linear light, and only of the chart under its centre.
const CHANNELS: &str = r#"
@if(ASHFOX_CHANNELS)
@group(3) @binding(115) var channel_rows: texture_2d<f32>;
@if(ASHFOX_CHANNEL_INDEX)
@group(3) @binding(113) var channel_index: texture_2d<f32>;
@if(ASHFOX_CHANNEL_INDEX)
@group(3) @binding(114) var channel_atlas: texture_2d<f32>;

@if(ASHFOX_CHANNEL_INDEX)
fn channel_centre(uv: vec2<f32>) -> vec2<i32> {
    let size = vec2<i32>(textureDimensions(channel_index));
    return clamp(vec2<i32>(floor(uv * vec2<f32>(size))), vec2<i32>(0), size - 1);
}

// The resolved albedo under the footprint; w is 0 when no channel texel is there.
@if(ASHFOX_CHANNEL_INDEX)
fn channel_texel(uv: vec2<f32>, row: i32) -> vec4<f32> {
    let size = vec2<f32>(textureDimensions(channel_index));
    let dx = dpdx(uv * size);
    let dy = dpdy(uv * size);
    let n = clamp(u32(ceil(max(length(dx), length(dy)))), 1u, 4u);
    let chart = textureLoad(channel_index, channel_centre(uv), 0).g;
    var sum = vec3<f32>(0.0);
    var count = 0.0;
    var painted = 0.0;
    for (var i = 0u; i < n; i++) {
        for (var j = 0u; j < n; j++) {
            let step = (vec2<f32>(f32(i), f32(j)) + 0.5) / f32(n) - 0.5;
            let p = channel_centre(uv + (dx * step.x + dy * step.y) / size);
            let id = textureLoad(channel_index, p, 0).rg;
            if id.y != chart { continue; }
            let entry = i32(id.x * 255.0 + 0.5);
            if entry == 0 {
                sum += textureLoad(channel_atlas, p, 0).rgb;
            } else {
                sum += textureLoad(channel_rows, vec2<i32>(entry, row), 0).rgb;
                painted = 1.0;
            }
            count += 1.0;
        }
    }
    return vec4<f32>(sum / max(count, 1.0), painted);
}
"#;

const WET_EXT_ENTRY: &str = r#"
@fragment
fn fragment(
    vertex_output: VertexOutput,
    @builtin(front_facing) is_front: bool,
) -> FragmentOutput {
    @if(VISIBILITY_RANGE_DITHER)
    visibility_range_dither(vertex_output.position, vertex_output.visibility_range_dither);
    var in = vertex_output;
    @if(ASHFOX_CHANNEL_ENTRIES && VERTEX_COLORS) let channel_entry = u32(in.color.a * 255.0 + 0.5);
    @if(ASHFOX_CHANNEL_ENTRIES && VERTEX_COLORS) { in.color.a = 1.0; }{BEFORE_SAMPLE}
    var here = wet;
    var sky = 1.;
    let room = room_at(in.world_position.xyz, in.world_normal);
    var covered_fixture = false;
    var leaf = false;
    @if(ASHFOX_TRIM && VERTEX_UVS_B) {
        sky = in.uv_b.y;
    }
    @if(ASHFOX_VOXEL_PAGES) {
        let fixture_layer = u32(in.color.a * 255.0 + 0.5) >= layers.glow_from;
        if fixture_layer {
            in.uv_b.x = voxel_fixture(room,in.world_position.xyz,in.world_normal);
        }
        let visibility = voxel_visibility(get_tag(in.instance_index), in.color.rgb, u32(round(in.uv_b.y)), fixture_layer);
        // A sprig and the wall behind it dim their light by what the face number lacks.
        let lit = 1. - abs(in.uv_b.y - round(in.uv_b.y)) / 0.49;
        in.color = vec4<f32>(vec3<f32>(visibility.x * lit), in.color.a);
        leaf = lit < 0.99;
        sky = visibility.z;
        covered_fixture = visibility.w > 0.;
        here.surface_wetness *= visibility.y;
        here.puddle_coverage *= visibility.y;
        here.rain_intensity *= visibility.y;
    }
    var pbr_input = pbr_input_from_standard_material(in, is_front);
    // Leaves reflect no sky, as in the meshes of the same crowns.
    if leaf { pbr_input.material.reflectance = vec3<f32>(0.); }
    // A named channel replaces the authored albedo, and what it gives off, with its row colour.
    @if(ASHFOX_CHANNELS) {
        let row = i32((get_tag(in.instance_index) >> 20u) & 0x7ffu);
        var authored = vec3<f32>(0.0);
        var chosen = vec3<f32>(0.0);
        var painted = false;
        var tint = material.base_color.rgb;
        @if(ASHFOX_CHANNEL_INDEX && VERTEX_UVS_A) {
            let texel = channel_texel(in.uv, row);
            if texel.w > 0.0 {
                chosen = texel.rgb;
                authored = textureLoad(channel_atlas, channel_centre(in.uv), 0).rgb;
                painted = true;
                @if(VERTEX_COLORS) { tint *= in.color.rgb; }
            }
        }
        @if(ASHFOX_CHANNEL_ENTRIES && VERTEX_COLORS) {
            if channel_entry > 0u {
                chosen = textureLoad(channel_rows, vec2<i32>(i32(channel_entry), row), 0).rgb;
                authored = in.color.rgb;
                painted = true;
            }
        }
        if painted {
            pbr_input.material.base_color = vec4<f32>(tint * chosen, pbr_input.material.base_color.a);
            let glow = pbr_input.material.emissive.rgb;
            let most = max(authored.r, max(authored.g, authored.b));
            pbr_input.material.emissive = vec4<f32>(
                chosen * (max(glow.r, max(glow.g, glow.b)) / max(most, 0.001)),
                pbr_input.material.emissive.a,
            );
        }
    }
    var basin = 0.0;
    var leaf_transmission = 0.0;
    let tag = get_tag(in.instance_index);
    var state = 0.0;
    @if(VERTEX_UVS_B) {
        state = fixture_state(tag, in.uv_b);
    }
    @if(ASHFOX_INSTANCE_FACTORS) {
        let index = factor_index(in.uv_b);
        let factors = instance_factors[index];
        pbr_input.material.emissive = vec4<f32>(factors.xyz, 1.0);
        pbr_input.material.perceptual_roughness = factors.w;
        pbr_input.material.metallic = instance_factors[index + 1u].x;
    }
    if (tag >> 31u) != 0u {
        let open_to_sky = 1.0 - f32(tag & 255u) / 255.0;
        here.surface_wetness *= open_to_sky;
        here.puddle_coverage *= open_to_sky;
        here.rain_intensity *= open_to_sky;
    }
    @if(VERTEX_UVS_A && VERTEX_COLORS && VERTEX_TANGENTS) {
        if layers.uv_scale > 0.0 {
            let tile = sample_layer(in);
            let layer = tile.layer;
            let traits = layers.surfaces[layer * 3u + 2u];
            let base = tile.base;
            let mr = textureSampleGrad(layer_mr, surface_sampler, tile.uv, tile.slice, tile.dx, tile.dy);
            let packed = textureSampleGrad(layer_normal, surface_sampler, tile.uv, tile.slice, tile.dx, tile.dy);
            pbr_input.N = tile.frame * (packed.xyz * 2.0 - vec3<f32>(1.0));
            let ao = pbr_input.diffuse_occlusion;
            pbr_input.diffuse_occlusion = select(ao * mr.r, min(ao, vec3(mr.r)), room < layers.room_end);
            if traits.w < 0.0 {
                here.shore_grid = vec4<f32>(0.);
                leaf_transmission = traits.x * layers.flora.w;
            } else if traits.w > 0.0 {
                basin = packed.a;
                here.response = layers.surfaces[layer * 3u + 1u];
                here.wall_coating = traits.x;
                here.porosity = traits.y;
            }
            let factor = pbr_input.material.base_color.rgb;
            pbr_input.material.base_color = vec4<f32>(base.rgb * factor, base.a);
            pbr_input.material.perceptual_roughness *= mr.g;
            pbr_input.material.metallic *= mr.b;
            let fixture = layer >= layers.glow_from;
            let stage = select(0.0, layers.glow_gain, fixture && room == layers.room_end);
            let gain = select(stage, 1.0, covered_fixture || state != 0.0 || layers.emission_gain > 0.0);
            let glow = pbr_input.material.emissive.rgb * base.rgb * gain;
            pbr_input.material.emissive = vec4<f32>(glow, 1.0);
            if traits.w != 0.0 && traits.z == 0.0 {
                here.shore_grid = vec4<f32>(0.);
                here.surface_wetness = 0.0;
                here.puddle_coverage = 0.0;
                here.rain_intensity = 0.0;
            }
        }
    }
    @if(!ASHFOX_INSTANCE_FACTORS) {
        if state > 0.0 && layers.uv_scale > 0.0 {
            pbr_input.material.emissive = vec4(pbr_input.material.base_color.rgb,1.0);
        }
    }
    // Emission-only draws need no BRDF. The material uniform keeps the
    // normal derivatives uniform, ahead of per-pixel cutouts.
    let only = layers.emission_gain > 0.0;
    var wet_res: AshfoxWetSurfaceResult;
    if !only {
        wet_res = ashfox_eval_wet_surface(
            pbr_input.material.base_color.rgb,
            pbr_input.material.perceptual_roughness,
            pbr_input.material.metallic,
            pbr_input.N,
            in.world_normal,
            in.world_position.xyz,
            basin,
            here,
            globals.time,
        );
        let closed = finalizeSurface(wet_res.normal, wet_res.perceptual_roughness);
        pbr_input.N = closed.xyz;
        pbr_input.material.perceptual_roughness = closed.w;
    }
    if only && state < 0.0 { discard; }
    let gain = select(1.0, layers.emission_gain, only);
    pbr_input.material.emissive = vec4(surface_emission(state, pbr_input.material.emissive.rgb, gain), 1.0);
    @if(MAY_DISCARD) {
        let coverage = mask_coverage(pbr_input.material.base_color.a, pbr_input.material.alpha_cutoff);
        if coverage == 0.0 { discard; }
        pbr_input.material.base_color.a = coverage;
    } @else {
        pbr_input.material.base_color = alpha_discard(
            pbr_input.material.flags, pbr_input.material.alpha_cutoff, pbr_input.material.base_color,
        );
    }
    if only {
        var result: FragmentOutput;
        let emitted = pbr_input.material.emissive.rgb * view.exposure;
        result.color = main_pass_post_lighting_processing(pbr_input, vec4(emitted, pbr_input.material.base_color.a));
        return result;
    }
    pbr_input.material.base_color = vec4<f32>(wet_res.base_color, pbr_input.material.base_color.a);
    if (wet_res.film_cov > 0.001) {
        let f0 = mix(0.04, ASHFOX_WET_F0, wet_res.film_cov);
        let f0_blend = select(wet_res.film_cov * 0.5, wet_res.pool_mask, wet_res.pool_mask > 0.001);
        pbr_input.material.reflectance = mix(
            pbr_input.material.reflectance,
            vec3<f32>(sqrt(f0 / 0.16)),
            f0_blend,
        );
    }
    // Shape the transmitted lobe with the same closed normal as Bevy lighting.
    if leaf_transmission > 0.0 {
        if lights.n_directional_lights > 0u {
            let sun = lights.directional_lights[0].direction_to_light;
            let half_dir = normalize(sun + pbr_input.N * 0.35);
            let back = pow(max(dot(pbr_input.V,-half_dir),0.00001), layers.flora.z);
            let wrap = saturate(0.42 - 0.58 * dot(pbr_input.N,sun));
            leaf_transmission += leaf_transmission * (1.0 - leaf_transmission) * saturate(back + 0.38 * wrap);
        }
        pbr_input.material.diffuse_transmission = leaf_transmission;
    }
    @if(ASHFOX_INSTANCE_FACTORS) {
        sky = f32(u32(round(in.uv_b.x)) >> 12u) / 255.;
        let block = f32(u32(round(in.uv_b.y)) >> 16u) / 15.;
        pbr_input.material.emissive += vec4(pbr_input.material.base_color.rgb * (block * block / 3.141593), 0.);
    }

    var out: FragmentOutput;
    if (pbr_input.material.flags & STANDARD_MATERIAL_FLAGS_UNLIT_BIT) == 0u {
        if room < layers.room_end {
            let emission = pbr_input.material.emissive;
            out.color = room_light(room,pbr_input,emission.rgb*mix(1.0,view.exposure,emission.a));
        } else {
            // Only outdoor PBR samples the sky. Room lighting already resolves
            // its apertures and applies diffuse occlusion to local lamps too.
            pbr_input.diffuse_occlusion *= sky;
            pbr_input.specular_occlusion *= sky;
            out.color = apply_pbr_lighting(pbr_input);
        }
    } else {
        out.color = pbr_input.material.base_color;
    }
    if room == layers.room_end && wet_res.pool_mask > 0.001 {
        let v = normalize(view.world_position - in.world_position.xyz);
        let refl = reflect(-v, pbr_input.N);
        let sky_miss = ashfox_wet_storm_env_radiance(
            refl,
            wet.env_horizon,
            wet.env_zenith,
            wet.storm,
            wet.cloud_cover,
            wet.daylight,
            pbr_input.material.perceptual_roughness,
        ) * view.exposure;
        let fr = clamp(wet_res.pool_mask * ashfox_wet_fresnel(max(dot(v, pbr_input.N), 0.0)), 0.0, 1.0);
        out.color = vec4<f32>(mix(out.color.rgb, sky_miss * sky, fr), out.color.a);
    }
{AFTER_LIGHTING}    out.color = main_pass_post_lighting_processing(pbr_input, out.color);
    return out;
}
"#;

/// Shared surface scale and wetness functions for props and regional terrain.
pub fn build_wet_kernel_wgsl() -> String {
    format!("{PATTERN_SCALE}\n{WET_SHADER_WGSL}")
}

/// Builds the Bevy 0.20.1 WESL shader asset wrapping `wet.wgsl` as the single kernel source.
pub fn build_wet_extension_shader() -> Shader {
    Shader::from_wesl(wet_surface_source("", ""), "ashfox://look/wet.wgsl")
}

pub(crate) fn wet_surface_source(before_sample: &str, after_lighting: &str) -> String {
    let entry = WET_EXT_ENTRY
        .replace("{BEFORE_SAMPLE}", before_sample)
        .replace("{AFTER_LIGHTING}", after_lighting);
    format!(
        "{WET_EXT_HEADER}\n{}\n{}\n{}\n{CHANNELS}\n{entry}",
        wet_layers(),
        include_str!("interiors.wgsl"),
        include_str!("voxel_shade.wgsl")
    )
}

pub(crate) const FLORA_VERTEX: Handle<Shader> =
    uuid_handle!("086f96e9-b66c-430a-9037-50ac2f4e4065");

/// Bind the same world-space wind for the scene and cluster vertex layouts.
pub fn flora_vertex_shader(source: &str) -> String {
    format!(
        r#"
@if(PREPASS_PIPELINE)
import bevy_render::globals::Globals;
@else
import bevy_pbr::render::mesh_view_bindings::globals;
{source}
@if(PREPASS_PIPELINE)
@group(0) @binding(1) var<uniform> globals: Globals;
{LAYER_UNIFORM}
{FLORA_WIND}
"#
    )
}

const FLORA_WIND: &str = r#"
fn flora_position(model: mat4x4<f32>, local: vec4<f32>, weight: f32, time: f32) -> vec4<f32> {
    let p = mesh_functions::mesh_position_local_to_world(model, local);
    let amp = layers.flora.x * clamp(weight, 0.0, 0.75);
    if amp <= 0.0 { return p; }
    let t = time * layers.flora.y;
    let gust = sin(t + dot(p.xyz,vec3(0.29,0.14,0.21)))
        * (0.68 + 0.32 * sin(t*0.43 + dot(p.xyz,vec3(-0.17,0.09,0.26))));
    let flutter = 0.22 * sin(t*1.85 + dot(p.xyz,vec3(0.71,0.53,-0.61)));
    let delta = vec3(0.82*gust-0.57*flutter,0.12*flutter,0.57*gust+0.82*flutter);
    return p + vec4(delta * amp, 0.0);
}
"#;

pub(crate) fn build_flora_vertex() -> Shader {
    let source = flora_vertex_shader(
        r#"
import bevy_pbr::render::{mesh_functions, view_transformations::position_world_to_clip};
@if(PREPASS_PIPELINE)
import bevy_pbr::prepass::io::{Vertex, VertexOutput, decompress_vertex};
@else
import bevy_pbr::render::forward_io::{Vertex, VertexOutput, decompress_vertex};

@vertex
fn vertex(input: Vertex) -> VertexOutput {
    let id = input.instance_index;
    let v = decompress_vertex(input, id);
    let model = mesh_functions::get_world_from_local(id);
    let local = vec4(v.position, 1.0);
    var out: VertexOutput;
    out.world_position = flora_position(model, local, v.uv_b.y, globals.time);
    out.position = position_world_to_clip(out.world_position.xyz);
    out.color = v.color;
    out.uv = v.uv;
    out.uv_b = v.uv_b;
    @if(!PREPASS_PIPELINE || NORMAL_PREPASS_OR_DEFERRED_PREPASS) {
        out.world_normal = mesh_functions::mesh_normal_local_to_world(v.normal, id);
        @if(VERTEX_TANGENTS)
        out.world_tangent = mesh_functions::mesh_tangent_local_to_world(model, v.tangent, id);
    }
    @if(PREPASS_PIPELINE && MOTION_VECTOR_PREPASS)
    out.previous_world_position = flora_position(mesh_functions::get_previous_world_from_local(id), local, v.uv_b.y, globals.time - globals.delta_time);
    @if(PREPASS_PIPELINE && UNCLIPPED_DEPTH_ORTHO_EMULATION) {
        out.unclipped_depth = out.position.z;
        out.position.z = min(out.position.z, 1.0);
    }
    @if(VERTEX_OUTPUT_INSTANCE_INDEX)
    out.instance_index = id;
    @if(VISIBILITY_RANGE_DITHER)
    out.visibility_range_dither = mesh_functions::get_visibility_range_dither_level(id, model[3]);
    return out;
}
"#,
    );
    Shader::from_wesl(source, "ashfox://look/flora.wesl")
}
