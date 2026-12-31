// What StandardMaterial cannot do for voxel terrain, and nothing else:
// 1. one of many textures per vertex, from an array, mapped by world position;
// 2. the packed occlusion, roughness, metal and height channels and their normals;
// 3. rain: wet films and puddles under open sky;
// 4. dark, dirty and water-holding joints between blocks;
// 5. the baked sky, bounce tint and lamp light of the vertices.
// Lighting, shadows, atmosphere and fog stay Bevy's.
@if(ASHFOX_GROUND_DEPTH)
import bevy_pbr::prepass::io::VertexOutput;
@if(ASHFOX_GROUND_DEPTH && PREPASS_FRAGMENT)
import bevy_pbr::prepass::io::FragmentOutput;
@if(ASHFOX_GROUND_DEPTH && MOTION_VECTOR_PREPASS)
import bevy_pbr::render::pbr_prepass_functions::calculate_motion_vector;
@if(!ASHFOX_GROUND_DEPTH)
import bevy_pbr::render::{
    forward_io::{VertexOutput, FragmentOutput},
    mesh_view_bindings::{view, lights},
    pbr_types::PbrInput,
    pbr_fragment::pbr_input_from_standard_material,
    pbr_functions::{apply_pbr_lighting, main_pass_post_lighting_processing},
};

struct RegionalTerrainParams {
    // Linear colour of the baked lamp light and, in w, its strength.
    lamp: vec4<f32>,
    // Share of the baked bounce tint, in x.
    tint: vec4<f32>,
    // Three response rows per layer, shared with placed structures.
    layers: array<vec4<f32>, 765>,
    glow: array<vec4<f32>, 255>,
};

// `REGIONAL_CONTACT_AO` of `spec/regionalIndex.ts`.
const CONTACT_TEXELS: f32 = 16.0;
const CONTACT_STRENGTH: f32 = 0.65;

@group(3) @binding(100) var<uniform> terrain: RegionalTerrainParams;
@group(3) @binding(101) var terrain_base: texture_2d_array<f32>;
@group(3) @binding(102) var terrain_sampler: sampler;
@group(3) @binding(103) var terrain_mr: texture_2d_array<f32>;
@group(3) @binding(106) var surface_sampler: sampler;
@group(3) @binding(104) var terrain_normal: texture_2d_array<f32>;
@group(3) @binding(105) var<uniform> wet_params: AshfoxWetParams;

@if(ASHFOX_GROUND_DEPTH)
fn cut_terrain(in: VertexOutput) {
    let layer = u32(round(in.uv_b.y)) >> 8u;
    let uv = in.uv * pattern_uv_scale(1., terrain.layers[layer * 3u + 2u]);
    let dx = dpdx(uv);
    let dy = dpdy(uv);
    if in.uv_b.x < 0. && textureSampleGrad(terrain_base, terrain_sampler, uv, physical_layer(layer), dx, dy).a < 0.5 {
        discard;
    }
}

@if(ASHFOX_GROUND_DEPTH && !PREPASS_FRAGMENT)
@fragment
fn fragment(in: VertexOutput) {
    cut_terrain(in);
}

@if(ASHFOX_GROUND_DEPTH && PREPASS_FRAGMENT)
@fragment
fn fragment(in: VertexOutput, @builtin(front_facing) front: bool) -> FragmentOutput {
    cut_terrain(in);
    var out: FragmentOutput;
    @if(UNCLIPPED_DEPTH_ORTHO_EMULATION)
    out.frag_depth = in.unclipped_depth;
    @if(NORMAL_PREPASS)
    // Both sides of a plant keep its upward normal.
    out.normal = vec4<f32>(normalize(select(-in.world_normal,in.world_normal,front || in.uv_b.x < 0.))*0.5+0.5,1.);
    @if(MOTION_VECTOR_PREPASS)
    out.motion_vector = calculate_motion_vector(in.world_position,in.previous_world_position);
    return out;
}

@if(!ASHFOX_GROUND_DEPTH)
@fragment
fn fragment(in: VertexOutput, @builtin(front_facing) is_front: bool) -> FragmentOutput {
    let pbr_input = terrain_input(in, is_front);
    var out: FragmentOutput;
    out.color = apply_pbr_lighting(pbr_input);
    out.color = main_pass_post_lighting_processing(pbr_input, out.color);
    return out;
}

@if(!ASHFOX_GROUND_DEPTH)
fn terrain_input(in: VertexOutput, is_front: bool) -> PbrInput {
    let wn = normalize(in.world_normal);
    // TEXCOORD_1.x addresses the contact ramp; it takes from indirect light only.
    let ramp = clamp((abs(in.uv_b.x) * CONTACT_TEXELS - 0.5) / (CONTACT_TEXELS - 1.0), 0.0, 1.0);
    let contact = 1.0 - CONTACT_STRENGTH * (1.0 - ramp);

    let surface = u32(round(in.uv_b.y));
    let layer = surface >> 8u;
    let traits = terrain.layers[layer * 3u + 2u];
    @if(MAY_DISCARD) {
        if in.uv_b.x < 0. {
            let uv = in.uv * pattern_uv_scale(1., traits);
            let paint = textureSampleGrad(terrain_base, terrain_sampler, uv, physical_layer(layer), dpdx(uv), dpdy(uv));
            if paint.a < 0.5 { discard; }
            var plant = pbr_input_from_standard_material(in, is_front);
            // Height on the authored texture, before trim, wind and distance.
            let v = 1. - in.uv.y;
            var albedo = paint.rgb;
            let support = surface & 255u;
            if support > 0u && v < 0.28 {
                // The last mip is the mean colour of the block below.
                let ground = textureSampleLevel(terrain_base, terrain_sampler, vec2<f32>(0.5), physical_layer(support - 1u), 16.).rgb
                    * mix(vec3<f32>(1.), in.color.gba, terrain.tint.x);
                let petal = textureSampleGrad(terrain_mr, surface_sampler, uv, physical_layer(layer), dpdx(uv), dpdy(uv)).b;
                albedo = mix(albedo, ground, (1. - smoothstep(0., 0.28, v)) * (1. - petal));
            }
            plant.material.base_color = vec4<f32>(albedo * mix(0.7, 1., smoothstep(0., 1., v)), 1.);
            // The up normal of a card is at a glancing angle to a level eye: no mirrored sky on it.
            plant.material.perceptual_roughness = 1.;
            plant.material.reflectance = vec3<f32>(0.);
            plant.material.metallic = 0.;
            plant.world_normal = wn;
            plant.N = wn;
            // Open paint has no material cavities. Only the sky and the root shade above occlude it.
            let occlusion = clamp(in.color.x,0.,1.);
            plant.diffuse_occlusion = vec3<f32>(occlusion);
            plant.specular_occlusion = occlusion;
            return plant;
        }
    }
    // Faces are axis aligned, so the plane of a face gives its texture axes. Tiles repeat every
    // metre, which a floating origin moving by whole cells keeps.
    let an = abs(wn);
    var t = vec3<f32>(1.0, 0.0, 0.0);
    var b = vec3<f32>(0.0, 0.0, 1.0);
    if an.x > an.y && an.x >= an.z {
        t = vec3<f32>(0.0, 0.0, select(1.0, -1.0, wn.x >= 0.0));
        b = vec3<f32>(0.0, -1.0, 0.0);
    } else if an.z > an.y {
        t = vec3<f32>(select(-1.0, 1.0, wn.z >= 0.0), 0.0, 0.0);
        b = vec3<f32>(0.0, -1.0, 0.0);
    }
    let phase = select(0.0, f32(surface & 255u) / 256.0, b.y < 0.0);
    let scale = pattern_uv_scale(terrain.tint.z, traits);
    let st = vec2<f32>(dot(in.world_position.xyz, t), dot(in.world_position.xyz, b) + phase) * scale;
    let dx = dpdx(st);
    let dy = dpdy(st);
    let slice = physical_layer(layer);
    let eye = view.world_position - in.world_position.xyz;
    let ray = vec3(dot(eye,t), dot(eye,b), dot(eye,wn));
    let uv = ashfox_relief_uv(terrain_mr, surface_sampler, slice, st, dx, dy, ray, terrain.layers[layer * 3u]);
    let base = textureSampleGrad(terrain_base, terrain_sampler, uv, slice, dx, dy);
    var pbr_input = pbr_input_from_standard_material(in, is_front);
    let mr = textureSampleGrad(terrain_mr, surface_sampler, uv, slice, dx, dy);
    let packed_normal = textureSampleGrad(terrain_normal, surface_sampler, uv, slice, dx, dy);
    let normal_t = packed_normal.xyz * 2.0 - vec3<f32>(1.0);

    let surf_ao = clamp(mr.r, 0.0, 1.0);
    let surf_height = clamp(mr.a, 0.0, 1.0);
    let crevice = ashfoxCreviceFactor(surf_ao, surf_height);
    let dirt = ashfoxCreviceDirt(crevice);

    let tint = mix(vec3<f32>(1.0), in.color.rgb, terrain.tint.x);
    pbr_input.material.base_color = vec4<f32>(base.rgb * dirt.x * tint, 1.0);
    pbr_input.material.perceptual_roughness = clamp(mr.g + dirt.y, 0.04, 0.98);
    pbr_input.material.metallic = mr.b;
    // Tangent space +Y is image up, against `b`.
    pbr_input.N = t * normal_t.x - b * normal_t.y + wn * max(normal_t.z, 0.001);

    let pool = in.color.a * in.color.a;
    let lamp = base.rgb * pool * terrain.lamp.rgb * terrain.lamp.w;
    let glow = base.rgb * terrain.glow[layer].rgb * terrain.tint.y;
    pbr_input.material.emissive = vec4<f32>(lamp + glow, 1.0);

    let sky_exposure = clamp(in.uv.y, 0.0, 1.0);
    let bank = in.world_tangent.xy;
    let above = in.world_position.y - bank.x / max(bank.y, 0.001);
    let capillary = bank.y * smoothstep(-0.08, 0.0, above)
        * (1.0 - smoothstep(0.06, mix(0.28, 0.60, traits.y), above));
    if traits.z > 0.0 && max(wet_params.surface_wetness, capillary) > 0.0 {
        var wet = wet_params;
        // Under a roof or a crown nothing gets wet.
        let rain = clamp(wet_params.surface_wetness, 0.0, 1.0);
        wet.surface_wetness = max(capillary, rain * ashfox_wet_smoothstep(0.02, 1.0, sky_exposure));
        wet.porosity = traits.y;
        wet.wall_coating = traits.x;
        wet.response = terrain.layers[layer * 3u + 1u];
        let res = ashfox_eval_wet_surface(
            pbr_input.material.base_color.rgb,
            pbr_input.material.perceptual_roughness,
            pbr_input.material.metallic,
            pbr_input.N,
            wn,
            in.world_position.xyz,
            packed_normal.a,
            wet,
        );
        pbr_input.material.base_color = vec4<f32>(res.base_color, 1.0);
        pbr_input.material.perceptual_roughness = res.perceptual_roughness;
        let film = res.film_cov;
        if film > 0.001 {
            let f0 = mix(0.04, ASHFOX_WET_F0, film);
            let standing = res.pool_mask;
            pbr_input.material.reflectance = mix(
                pbr_input.material.reflectance,
                vec3<f32>(sqrt(f0 / 0.16)),
                select(film * 0.5, standing, standing > 0.001),
            );
        }
        pbr_input.N = res.normal;
    }
    let sky_access = clamp(in.uv.x,0.,1.);
    let closed = finalizeSurface(pbr_input.N, pbr_input.material.perceptual_roughness);
    pbr_input.N = closed.xyz;
    pbr_input.material.perceptual_roughness = closed.w;

    var sun_nl = 1.0;
    if lights.n_directional_lights > 0u {
        sun_nl = max(dot(pbr_input.N, lights.directional_lights[0].direction_to_light), 0.0);
    }
    let micro = ashfoxMicroShadow(sun_nl, surf_ao);
    let cavity = ashfoxPomCavityAmbient(surf_ao, surf_height, micro);
    let view_dir = normalize(view.world_position - in.world_position.xyz);
    pbr_input.diffuse_occlusion = vec3<f32>(contact * cavity * sky_access);
    pbr_input.specular_occlusion = ashfoxSpecularOcclusion(
        max(dot(pbr_input.N, view_dir), 0.0),
        surf_ao,
        pbr_input.material.perceptual_roughness,
    ) * contact * sky_access;

    return pbr_input;
}
