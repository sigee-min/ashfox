// What StandardMaterial cannot do for voxel terrain, and nothing else:
// 1. one of many textures per vertex, from an array, mapped by world position;
// 2. the packed occlusion, roughness, metal and height channels and their normals;
// 3. rain: wet films and puddles under open sky;
// 4. dark, dirty and water-holding joints between blocks;
// 5. the baked sky, bounce tint and lamp light of the vertices.
// Lighting, shadows, atmosphere and fog stay Bevy's.
import bevy_pbr::render::{
    forward_io::{VertexOutput, FragmentOutput},
    mesh_view_bindings::{view, lights},
    pbr_fragment::pbr_input_from_standard_material,
    pbr_functions::{apply_pbr_lighting, main_pass_post_lighting_processing},
};

struct RegionalTerrainParams {
    // Linear colour of the baked lamp light and, in w, its strength.
    lamp: vec4<f32>,
    // Share of the baked bounce tint, in x.
    tint: vec4<f32>,
    // Per texture layer: porosity u8 | puddle affinity u8 << 8 | wet << 16.
    layers: array<vec4<u32>, 64>,
    glow: array<vec4<f32>, 256>,
};

// `REGIONAL_CONTACT_AO` of `spec/regionalIndex.ts`.
const CONTACT_TEXELS: f32 = 16.0;
const CONTACT_STRENGTH: f32 = 0.65;

@group(3) @binding(100) var<uniform> terrain: RegionalTerrainParams;
@group(3) @binding(101) var terrain_base: texture_2d_array<f32>;
@group(3) @binding(102) var terrain_sampler: sampler;
@group(3) @binding(103) var terrain_mr: texture_2d_array<f32>;
@group(3) @binding(104) var terrain_normal: texture_2d_array<f32>;
@group(3) @binding(105) var<uniform> wet_params: AshfoxWetParams;

@fragment
fn fragment(in: VertexOutput, @builtin(front_facing) is_front: bool) -> FragmentOutput {
    var pbr_input = pbr_input_from_standard_material(in, is_front);
    let wn = normalize(in.world_normal);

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
    let uv = vec2<f32>(dot(in.world_position.xyz, t), dot(in.world_position.xyz, b)) * terrain.tint.z;
    let layer = u32(in.uv_b.y * 255.0 + 0.5);
    let base = textureSample(terrain_base, terrain_sampler, uv, layer);
    let mr = textureSample(terrain_mr, terrain_sampler, uv, layer);
    let packed_normal = textureSample(terrain_normal, terrain_sampler, uv, layer);
    let normal_t = packed_normal.xyz * 2.0 - vec3<f32>(1.0);
    let traits = terrain.layers[layer / 4u][layer % 4u];

    let surf_ao = clamp(mr.r, 0.0, 1.0);
    let surf_height = clamp(mr.a, 0.0, 1.0);
    let crevice = ashfoxCreviceFactor(surf_ao, surf_height);
    let dirt = ashfoxCreviceDirt(crevice);
    let tint = mix(vec3<f32>(1.0), in.color.rgb, terrain.tint.x);
    pbr_input.material.base_color = vec4<f32>(base.rgb * dirt.x * tint, 1.0);
    pbr_input.material.perceptual_roughness = clamp(clamp(mr.g, 0.04, 1.0) + dirt.y, 0.04, 0.98);
    pbr_input.material.metallic = mr.b;
    // Tangent space +Y is image up, against `b`.
    pbr_input.N = normalize(t * normal_t.x - b * normal_t.y + wn * max(normal_t.z, 0.001));

    let pool = in.color.a * in.color.a;
    let lamp = base.rgb * pool * terrain.lamp.rgb * terrain.lamp.w;
    // The pool is luminance, exposed like the lamps it stands in for; what the layer itself
    // gives off is authored as the look shows it. Alpha 0 takes the sum as it is.
    let glow = base.rgb * terrain.glow[layer].rgb * terrain.tint.y;
    pbr_input.material.emissive = vec4<f32>(lamp * view.exposure + glow, 0.0);

    let sky_access = clamp(in.uv.x, 0.03, 1.0);
    let sky_exposure = clamp(in.uv.y, 0.0, 1.0);
    if (traits & 65536u) != 0u {
        let affinity = f32((traits >> 8u) & 255u) / 255.0;
        var wet = wet_params;
        // Under a roof or a crown nothing gets wet.
        let rain = clamp(wet_params.surface_wetness, 0.0, 1.0);
        wet.surface_wetness = rain * ashfox_wet_smoothstep(0.02, 1.0, sky_exposure);
        wet.porosity = f32(traits & 255u) / 255.0;
        wet.surf_affinity = affinity;
        wet.has_basin = 1.0;
        let res = ashfox_eval_wet_surface(
            pbr_input.material.base_color.rgb,
            pbr_input.material.perceptual_roughness,
            pbr_input.material.metallic,
            0.0,
            pbr_input.material.clearcoat_perceptual_roughness,
            pbr_input.N,
            wn,
            in.world_position.xyz,
            surf_height,
            wet,
        );
        let joint = ashfox_wet_smoothstep(0.35, 0.65, affinity)
            * ashfox_wet_smoothstep(0.15, 0.85, clamp(packed_normal.a, 0.0, 1.0))
            * ashfoxCreviceWater(wet.surface_wetness, surf_ao, surf_height)
            * clamp(wet.puddle_coverage, 0.0, 1.0)
            * ashfox_wet_smoothstep(0.84, 0.96, max(wn.y, 0.0));
        pbr_input.material.base_color = vec4<f32>(res.base_color, 1.0);
        pbr_input.material.perceptual_roughness = min(
            res.perceptual_roughness,
            mix(res.perceptual_roughness, ASHFOX_WET_POOL_ROUGHNESS, joint),
        );
        let film = max(res.film_cov, joint);
        if film > 0.001 {
            let f0 = mix(0.04, ASHFOX_WET_F0, film);
            let standing = max(res.pool_mask, joint);
            pbr_input.material.reflectance = mix(
                pbr_input.material.reflectance,
                vec3<f32>(sqrt(f0 / 0.16)),
                select(film * 0.5, standing, standing > 0.001),
            );
        }
        pbr_input.N = res.normal;
        if joint > res.pool_mask {
            let ripple = ashfox_wet_pool_normal(
                in.world_position.xz,
                wet.ripple_time,
                wet.rain_intensity,
            );
            pbr_input.N = normalize(mix(res.normal, ripple, joint));
        }
    }

    var sun_nl = 1.0;
    if lights.n_directional_lights > 0u {
        sun_nl = max(dot(pbr_input.N, lights.directional_lights[0].direction_to_light), 0.0);
    }
    let micro = ashfoxMicroShadow(sun_nl, surf_ao);
    let cavity = ashfoxPomCavityAmbient(surf_ao, surf_height, micro);
    // TEXCOORD_1.x addresses the contact ramp; it takes from indirect light only.
    let ramp = clamp((in.uv_b.x * CONTACT_TEXELS - 0.5) / (CONTACT_TEXELS - 1.0), 0.0, 1.0);
    let contact = 1.0 - CONTACT_STRENGTH * (1.0 - ramp);
    let view_dir = normalize(view.world_position - in.world_position.xyz);
    pbr_input.diffuse_occlusion = vec3<f32>(contact * cavity * sky_access);
    pbr_input.specular_occlusion = ashfoxSpecularOcclusion(
        max(dot(pbr_input.N, view_dir), 0.0),
        surf_ao,
        pbr_input.material.perceptual_roughness,
    ) * contact * sky_access;

    var out: FragmentOutput;
    out.color = apply_pbr_lighting(pbr_input);
    out.color = main_pass_post_lighting_processing(pbr_input, out.color);
    return out;
}
