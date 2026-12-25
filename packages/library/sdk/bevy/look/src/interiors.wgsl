// One shared texture per look. A room starts with its clear bounds and the
// offsets of the next room, its openings and its lamps, in texels.
@group(3) @binding(106) var room_records: texture_2d<f32>;

fn record_at(i: u32) -> vec4<f32> {
    return textureLoad(room_records, vec2<u32>(i % 256u, i / 256u), 0);
}

// Quantized faces can extend past each other at a wall/floor junction.
// Allow one shared edge tolerance tangentially, and use the geometric normal
// to choose the lit side of a partition.
const ROOM_EDGE: f32 = 0.002;
fn room_at(position: vec3<f32>, normal: vec3<f32>) -> u32 {
    let p = position + normal * ROOM_EDGE;
    let edge = (vec3(1.0) - abs(normal)) * ROOM_EDGE;
    var i = 0u;
    while i < layers.room_end {
        let lo = record_at(i);
        if all(p >= lo.xyz-edge) && all(p < record_at(i+1u).xyz+edge) { return i; }
        let next = u32(lo.w);
        if next <= i { break; }
        i = next;
    }
    return layers.room_end;
}

// Segment against opaque sixteenth-block runs, with the end points excluded.
fn blocked(start: u32, end: u32, p: vec3<f32>, ray: vec3<f32>) -> bool {
    let inv = 1.0 / select(ray, vec3(0.000001), abs(ray) < vec3(0.000001));
    for (var j = start; j < end; j += 2u) {
        let a = (record_at(j).xyz - p) * inv;
        let b = (record_at(j+1u).xyz - p) * inv;
        let lo = min(a,b);
        let hi = max(a,b);
        if max(max(lo.x,lo.y),max(lo.z,0.001)) < min(min(hi.x,hi.y),min(hi.z,0.999)) { return true; }
    }
    return false;
}

fn room_light(i: u32, surface: PbrInput) -> vec4<f32> {
    let lo = record_at(i);
    let hi = record_at(i+1u);
    let bounce = record_at(i+2u);
    let p = surface.world_position.xyz + surface.world_normal * ROOM_EDGE;
    let n = surface.N;
    let m = surface.material;
    let size = hi.xyz-lo.xyz;
    let walls = 2.0 * (size.x*size.y + size.y*size.z + size.z*size.x);
    var brdf: lighting::LightingInput;
    let nv = max(dot(n,surface.V),0.0001);
    let rough = lighting::perceptualRoughnessToRoughness(m.perceptual_roughness);
    brdf.layers[0].NdotV = nv;
    brdf.layers[0].N = n;
    brdf.layers[0].R = reflect(-surface.V,n);
    brdf.layers[0].perceptual_roughness = m.perceptual_roughness;
    brdf.layers[0].roughness = rough;
    brdf.P = p;
    brdf.V = surface.V;
    brdf.diffuse_color = calculate_diffuse_color(m.base_color.rgb,m.metallic,m.specular_transmission,m.diffuse_transmission);
    brdf.metallic = m.metallic;
    brdf.F0_dielectric = calculate_F0_dielectric(m.reflectance);
    brdf.F0_metallic = m.base_color.rgb;
    brdf.F_ab = lighting::F_AB(m.perceptual_roughness,nv);
    var incident = vec3(0.0);
    var direct = vec3(0.0);
    var sunlit = false;
    var j = u32(hi.w);
    while j < u32(bounce.w) {
        let a = record_at(j);
        let b = record_at(j+1u);
        let outward = record_at(j+2u);
        let source = record_at(j+3u).xyz;
        let blockers = j + 4u;
        j = blockers + 2u*u32(b.w);
        let center = (a.xyz+b.xyz)*0.5;
        let ray = center-p;
        // Project the outer face onto the inner face. Only their overlap
        // can see the sky through the full thickness of a voxel wall.
        let axis = abs(outward.xyz);
        let depth = dot(b.xyz-a.xyz,axis)*0.5;
        let dist = dot(ray,outward.xyz);
        let ratio = saturate((dist-depth)/max(dist+depth,0.0001));
        let inner = max(a.xyz,mix(p,a.xyz,ratio));
        let upper = min(b.xyz,mix(p,b.xyz,ratio));
        let span = max(upper-inner,vec3(0.0));
        let visible = dot(span.yzx*span.zxy,axis)/max(ratio*ratio,0.000001);
        let full = b.xyz-a.xyz;
        let fraction = a.w / dot(full.yzx*full.zxy,axis);
        let projected = min(visible*fraction,a.w);
        let sample_ray = mix((inner+upper)*0.5-p,ray,axis);
        let d = normalize(sample_ray);
        let area = projected*max(dot(outward.xyz,d),0.0);
        if !blocked(i+3u,u32(hi.w),p,sample_ray) {
            // Projected solid angle and first diffuse reflection from the room surfaces.
            let omega = area / (dot(sample_ray,sample_ray)+area/3.141593);
            incident += source*(omega*max(dot(n,d),0.0)/3.141593 + bounce.xyz*area/walls);
        }
        if outward.w > 0.0 && lights.n_directional_lights > 0u {
            let l = lights.directional_lights[0].direction_to_light;
            let cos = dot(outward.xyz,l);
            if cos > 0.0 {
                let near = p+l*((dist-depth)/cos);
                let far = p+l*((dist+depth)/cos);
                let extent = (b.xyz-a.xyz)*0.5+vec3(0.0001);
                if all(max(abs(near-center),abs(far-center)) <= extent)
                    && !blocked(blockers,j,p,far-p+l*(2.0*depth/cos)) && !blocked(i+3u,u32(hi.w),p,far-p) {sunlit = true;}
            }
        }
    }
    if sunlit {
        var shade = 1.0;
        if (surface.flags & MESH_FLAGS_SHADOW_RECEIVER_BIT) != 0u
            && (lights.directional_lights[0].flags & DIRECTIONAL_LIGHT_FLAGS_SHADOWS_ENABLED_BIT) != 0u {
            let z = (view.view_from_world * surface.world_position).z;
            shade = shadows::fetch_directional_shadow(0u,surface.world_position,surface.world_normal,z,surface.frag_coord.xy);
        }
        direct += lighting::directional_light(0u,&brdf,true)*shade;
    }
    for (var k = u32(bounce.w); k < u32(lo.w); k += 2u) {
        let lamp = record_at(k);
        let power = record_at(k+1u);
        let ray = lamp.xyz-p;
        let d2 = dot(ray,ray);
        if d2 >= lamp.w*lamp.w || blocked(i+3u,u32(hi.w),p,ray) {continue;}
        let phase = globals.time*7.0 + lamp.x + lamp.z*3.0;
        let intensity = power.xyz*(1.0-power.w*(0.5+0.25*(sin(phase)+sin(phase*2.3))));
        let falloff = lighting::getDistanceAttenuation(max(d2,0.04),1.0/(lamp.w*lamp.w));
        var angles = lighting::derive_lighting_input(n,surface.V,normalize(ray));
        let f = brdf.diffuse_color*lighting::Fd_Burley(&brdf,&angles)+lighting::specular(&brdf,&angles,rough,1.0);
        direct += f*intensity*(falloff*angles.NdotL);
        // Reflected flux also falls with distance, even inside a single room.
        incident += intensity*bounce.xyz*(4.0/(walls+12.56637*d2));
    }
    let reflected = (direct + incident*brdf.diffuse_color)*view.exposure;
    let emission = m.emissive.rgb*mix(1.0,view.exposure,m.emissive.a);
    return vec4(reflected*surface.diffuse_occlusion+emission,m.base_color.a);
}
