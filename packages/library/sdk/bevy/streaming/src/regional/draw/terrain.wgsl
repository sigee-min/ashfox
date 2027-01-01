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
            // Root occlusion darkens the plant's own paint only; the ground it melts into carries none.
            plant.material.base_color = vec4<f32>(paint.rgb * mix(0.7, 1., smoothstep(0., 1., v)), 1.);
            // The up normal of a card is at a glancing angle to a level eye: no mirrored sky on it.
            plant.material.perceptual_roughness = 1.;
            plant.material.reflectance = vec3<f32>(0.);
            plant.material.metallic = 0.;
            plant.world_normal = wn;
            plant.N = wn;
            // Open paint has no material cavities. Only the sky and the root shade occlude it.
            let sky = clamp(in.color.x,0.,1.);
            plant.diffuse_occlusion = vec3<f32>(sky);
            plant.specular_occlusion = sky;
            // The ground this pixel hides: the eye ray carried down to the block top
            // the plant stands on. Its footprint is taken outside the branch below.
            let top = in.world_tangent.x;
            let from_eye = in.world_position.xyz - view.world_position;
            let reach = clamp((top - view.world_position.y) / min(from_eye.y, -0.001), 1., 4.);
            let hit = vec3<f32>(view.world_position.x + from_eye.x * reach, top, view.world_position.z + from_eye.z * reach);
            let support = surface & 255u;
            let below = max(support, 1u) - 1u;
            let st = hit.xz * pattern_uv_scale(terrain.tint.z, terrain.layers[below * 3u + 2u]);
            let dx = dpdx(st);
            let dy = dpdy(st);
            if support == 0u || v >= 0.1 { return plant; }
            let petal = textureSampleGrad(terrain_mr, surface_sampler, uv, physical_layer(layer), dpdx(uv), dpdy(uv)).b;
            // Only an eye above the block top sees that face: none of it at the plane, all half a
            // block up.
            let seen = smoothstep(0., 0.5 * in.world_tangent.y, view.world_position.y - top);
            let root = (1. - smoothstep(0., 0.1, v)) * (1. - petal) * seen;
            // At the root a plant is that ground, shaded by the ground's own function.
            let ground = ground_at(
                in, pbr_input_from_standard_material(in, is_front), below, hit, st, dx, dy,
                Frame(vec3<f32>(1.,0.,0.), vec3<f32>(0.,0.,1.), wn),
                Baked(mix(vec3<f32>(1.), in.color.gba, terrain.tint.x), 1., sky, sky, 0., vec2<f32>(0.)),
            );
            plant.material.base_color = mix(plant.material.base_color, ground.material.base_color, root);
            plant.material.perceptual_roughness = mix(1., ground.material.perceptual_roughness, root);
            plant.material.reflectance = ground.material.reflectance * root;
            plant.material.emissive = mix(plant.material.emissive, ground.material.emissive, root);
            plant.N = normalize(mix(wn, ground.N, root));
            plant.diffuse_occlusion = mix(plant.diffuse_occlusion, ground.diffuse_occlusion, root);
            plant.specular_occlusion = mix(sky, ground.specular_occlusion, root);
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
    return ground_at(
        in, pbr_input_from_standard_material(in, is_front), layer, in.world_position.xyz, st, dpdx(st), dpdy(st),
        Frame(t, b, wn),
        Baked(
            mix(vec3<f32>(1.0), in.color.rgb, terrain.tint.x),
            contact,
            clamp(in.uv.x,0.,1.),
            clamp(in.uv.y, 0.0, 1.0),
            in.color.a * in.color.a,
            in.world_tangent.xy,
        ),
    );
}

@if(!ASHFOX_GROUND_DEPTH)
fn ground_at(
    in: VertexOutput,
    seed: PbrInput,
    layer: u32,
    point: vec3<f32>,
    st: vec2<f32>,
    dx: vec2<f32>,
    dy: vec2<f32>,
    frame: Frame,
    baked: Baked,
) -> PbrInput {
    let slice = physical_layer(layer);
    let eye = view.world_position - point;
    let ray = vec3(dot(eye,frame.t), dot(eye,frame.b), dot(eye,frame.n));
    let uv = ashfox_relief_uv(terrain_mr, surface_sampler, slice, st, dx, dy, ray, terrain.layers[layer * 3u]);
    let base = textureSampleGrad(terrain_base, terrain_sampler, uv, slice, dx, dy);
    let mr = textureSampleGrad(terrain_mr, surface_sampler, uv, slice, dx, dy);
    let packed_normal = textureSampleGrad(terrain_normal, surface_sampler, uv, slice, dx, dy);
    return ground_surface(in, seed, layer, point, base, mr, packed_normal, frame, baked);
}

// The axes of a face and its normal.
struct Frame {
    t: vec3<f32>,
    b: vec3<f32>,
    n: vec3<f32>,
}

// What the vertices carry for a ground face.
struct Baked {
    tint: vec3<f32>,
    contact: f32,
    sky_access: f32,
    sky_exposure: f32,
    lamp_pool: f32,
    bank: vec2<f32>,
}

// The one owner of how a ground texel looks.
@if(!ASHFOX_GROUND_DEPTH)
fn ground_surface(
    in: VertexOutput,
    seed: PbrInput,
    layer: u32,
    point: vec3<f32>,
    base: vec4<f32>,
    mr: vec4<f32>,
    packed_normal: vec4<f32>,
    frame: Frame,
    baked: Baked,
) -> PbrInput {
    let wn = frame.n;
    let traits = terrain.layers[layer * 3u + 2u];
    let normal_t = packed_normal.xyz * 2.0 - vec3<f32>(1.0);
    var pbr_input = seed;
    let surf_ao = clamp(mr.r, 0.0, 1.0);
    let surf_height = clamp(mr.a, 0.0, 1.0);
    let crevice = ashfoxCreviceFactor(surf_ao, surf_height);
    let dirt = ashfoxCreviceDirt(crevice);

    pbr_input.material.base_color = vec4<f32>(base.rgb * dirt.x * baked.tint, 1.0);
    pbr_input.material.perceptual_roughness = clamp(mr.g + dirt.y, 0.04, 0.98);
    pbr_input.material.metallic = mr.b;
    // Tangent space +Y is image up, against `b`.
    pbr_input.N = frame.t * normal_t.x - frame.b * normal_t.y + wn * max(normal_t.z, 0.001);

    let lamp = base.rgb * baked.lamp_pool * terrain.lamp.rgb * terrain.lamp.w;
    let glow = base.rgb * terrain.glow[layer].rgb * terrain.tint.y;
    pbr_input.material.emissive = vec4<f32>(lamp + glow, 1.0);

    let bank = baked.bank;
    let above = point.y - bank.x / max(bank.y, 0.001);
    let capillary = bank.y * smoothstep(-0.08, 0.0, above)
        * (1.0 - smoothstep(0.06, mix(0.28, 0.60, traits.y), above));
    if traits.z > 0.0 && max(wet_params.surface_wetness, capillary) > 0.0 {
        var wet = wet_params;
        // Under a roof or a crown nothing gets wet.
        let rain = clamp(wet_params.surface_wetness, 0.0, 1.0);
        wet.surface_wetness = max(capillary, rain * ashfox_wet_smoothstep(0.02, 1.0, baked.sky_exposure));
        wet.porosity = traits.y;
        wet.wall_coating = traits.x;
        wet.response = terrain.layers[layer * 3u + 1u];
        let res = ashfox_eval_wet_surface(
            pbr_input.material.base_color.rgb,
            pbr_input.material.perceptual_roughness,
            pbr_input.material.metallic,
            pbr_input.N,
            wn,
            point,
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
    let closed = finalizeSurface(pbr_input.N, pbr_input.material.perceptual_roughness);
    pbr_input.N = closed.xyz;
    pbr_input.material.perceptual_roughness = closed.w;

    var sun_nl = 1.0;
    if lights.n_directional_lights > 0u {
        sun_nl = max(dot(pbr_input.N, lights.directional_lights[0].direction_to_light), 0.0);
    }
    let micro = ashfoxMicroShadow(sun_nl, surf_ao);
    let cavity = ashfoxPomCavityAmbient(surf_ao, surf_height, micro);
    let view_dir = normalize(view.world_position - point);
    pbr_input.diffuse_occlusion = vec3<f32>(baked.contact * cavity * baked.sky_access);
    pbr_input.specular_occlusion = ashfoxSpecularOcclusion(
        max(dot(pbr_input.N, view_dir), 0.0),
        surf_ao,
        pbr_input.material.perceptual_roughness,
    ) * baked.contact * baked.sky_access;

    return pbr_input;
}
