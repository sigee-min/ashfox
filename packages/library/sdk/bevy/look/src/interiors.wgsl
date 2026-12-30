// Quantized faces can extend past each other at a wall/floor junction.
// Allow one shared edge tolerance tangentially, and use the geometric normal
// to choose the lit side of a partition.
const ROOM_EDGE: f32 = 0.002;
fn room_at(position: vec3<f32>, normal: vec3<f32>) -> u32 {
    let p = position + normal * ROOM_EDGE;
    let edge = (vec3(1.0) - abs(normal)) * ROOM_EDGE;
    if layers.room_end == 0u { return 0u; }
    var reveal = layers.room_end;
    // Each bounds pair addresses a placement's [first,end) range. The
    // first range starts immediately after this dense index.
    let count = u32(record_at(0u).w);
    for (var k = 0u; k < count; k += 2u) {
        let low = record_at(k);
        let high = record_at(k+1u);
        if any(p < low.xyz-edge) || any(p >= high.xyz+edge) { continue; }
        var i = u32(low.w);
        while i < u32(high.w) {
            let lo = record_at(i);
            let hi = record_at(i+1u);
            if all(p >= lo.xyz-edge) && all(p < hi.xyz+edge) {
                if !blocked(i+4u,u32(hi.w),p,vec3(0.0)) { return i; }
            }
            if opening_at(i,lo,hi,p,normal) { reveal = i; }
            let next = u32(lo.w);
            if next <= i { break; }
            i = next;
        }
    }
    return reveal;
}

// Segment against opaque sixteenth-block runs, with the end points excluded.
fn blocked(start: u32, end: u32, p: vec3<f32>, ray: vec3<f32>) -> bool {
    return room_shadow(start,end,p,ray,0.999) != 0u;
}

const PARTITION: u32 = 2u;
fn room_shadow(start: u32, end: u32, p: vec3<f32>, ray: vec3<f32>, stop_at: f32) -> u32 {
    var shadow = PARTITION;
    let inv = 1.0 / select(ray, vec3(0.000001), abs(ray) < vec3(0.000001));
    for (var j = start; j < end; j += 2u) {
        let box_min = record_at(j);
        let a = (box_min.xyz - p) * inv;
        let b = (record_at(j+1u).xyz - p) * inv;
        let lo = min(a,b);
        let hi = max(a,b);
        let limit = select(stop_at,0.999,shadow == 1u || box_min.w > 0.);
        if max(max(lo.x,lo.y),max(lo.z,0.001)) < min(min(hi.x,hi.y),min(hi.z,limit)) {
            if box_min.w == 0.0 { return shadow; }
            if box_min.w > 0.0 { shadow = 1u; }
        } else {
            j += u32(abs(box_min.w));
        }
    }
    return 0u;
}

// Accept the room-facing surfaces of leaves, frames and treads, or a
// reveal facing across the clear span. Never claim an outward face.
fn opening_at(i: u32, lo: vec4<f32>, hi: vec4<f32>, p: vec3<f32>, normal: vec3<f32>) -> bool {
    var j = u32(hi.w);
    let end = u32(record_at(i+2u).y);
    while j < end {
        let a = record_at(j);
        let b = record_at(j+1u);
        let outward = record_at(j+2u);
        let blockers = j+4u;
        let recess = blockers+2u*u32(b.w);
        let split_or_count = record_at(j+3u).w;
        j = recess+2u*select(u32(split_or_count),0u,outward.w > 0.0);
        // A partial step opens upwards into its linked room. The empty
        // slices are receivers only, separate from the transmitting cut.
        for (var k = recess; k < j; k += 2u) {
            let low = record_at(k).xyz;
            let high = record_at(k+1u).xyz;
            if any(p < low) || any(p >= high) || normal.y < -0.001 || dot((low+high)*0.5-p,normal) <= 0.0 { continue; }
            let target_p = vec3(p.x,lo.y+ROOM_EDGE,p.z);
            if all(target_p >= lo.xyz) && all(target_p < hi.xyz) && !blocked(i+4u,u32(hi.w),p,target_p-p) { return true; }
        }
        if a.w <= 0.0 || any(p < a.xyz) || any(p >= b.xyz) { continue; }
        let axis = outward.xyz;
        let facing = dot(axis,normal);
        if facing > 0.001 { continue; }
        let middle = (a.xyz+b.xyz)*0.5;
        if facing >= -0.001 {
            if dot(middle-p,normal) <= 0.0 { continue; }
            if outward.w > 0.0 {
                // Exterior owns the plane itself. Bare openings split halfway.
                let depth = dot(b.xyz-a.xyz,abs(axis));
                // A quarter turn can round the projected depth a few ulps inward.
                if dot(p-middle,axis) >= (split_or_count-0.5-0.000001)*depth { continue; }
            } else if (dot(p-middle,abs(axis)) >= 0.0) == (dot(axis,vec3(1.0)) > 0.0) {
                // Linked reveals split at the midpoint, positive half inclusive.
                continue;
            }
        }
        let mouth = middle - axis*(b.xyz-a.xyz)*0.5;
        let into_room = p+axis*(dot(mouth-p,axis)-ROOM_EDGE);
        if any(into_room < lo.xyz) || any(into_room >= hi.xyz) { continue; }
        if !blocked(blockers,recess,p,into_room-p) && !blocked(i+4u,u32(hi.w),p,into_room-p) { return true; }
    }
    return false;
}

fn room_light(i: u32, surface: PbrInput, emission: vec3<f32>) -> vec4<f32> {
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
    var incident = record_at(i+3u).xyz;
    var direct = vec3(0.0);
    var sunlit = 0.0;
    var j = u32(hi.w);
    while j < u32(bounce.y) {
        let a = record_at(j);
        let b = record_at(j+1u);
        let outward = record_at(j+2u);
        let source = record_at(j+3u);
        let blockers = j + 4u;
        j = blockers + 2u*u32(b.w+select(source.w,0.0,outward.w > 0.0));
        let center = (a.xyz+b.xyz)*0.5;
        let ray = center-p;
        // The recorded clear area already excludes opaque aperture cells.
        let d2 = max(dot(ray,ray),0.000001);
        let d = ray*inverseSqrt(d2);
        let area = a.w*max(dot(outward.xyz,d),0.0);
        let cosine = max(dot(n,d),0.0);
        if area > 0.0 && cosine > 0.0 && !blocked(i+4u,u32(hi.w),p,ray) {
            let omega = area / (d2+area/3.141593);
            incident += source.xyz*omega*cosine/3.141593;
        }
        if outward.w > 0.0 && lights.n_directional_lights > 0u {
            let l = lights.directional_lights[0].direction_to_light;
            let cos = dot(outward.xyz,l);
            if cos > 0.0 {
                let depth = dot(b.xyz-a.xyz,abs(outward.xyz))*0.5;
                let dist = dot(ray,outward.xyz);
                let near = p+l*((dist-depth)/cos);
                let far = p+l*((dist+depth)/cos);
                let extent = (b.xyz-a.xyz)*0.5+vec3(0.0001);
                if all(max(abs(near-center),abs(far-center)) <= extent)
                    && !blocked(blockers,j,p,far-p+l*(2.0*depth/cos)) && !blocked(i+4u,u32(hi.w),p,far-p) {sunlit = outward.w;}
            }
        }
    }
    if sunlit > 0.0 {
        var shade = 1.0;
        if (surface.flags & MESH_FLAGS_SHADOW_RECEIVER_BIT) != 0u
            && (lights.directional_lights[0].flags & DIRECTIONAL_LIGHT_FLAGS_SHADOWS_ENABLED_BIT) != 0u {
            let z = (view.view_from_world * surface.world_position).z;
            shade = shadows::fetch_directional_shadow(0u,surface.world_position,surface.world_normal,z,surface.frag_coord.xy);
        }
        direct += lighting::directional_light(0u,&brdf,true)*shade*sunlit;
    }
    for (var k = u32(bounce.w); k < u32(lo.w); k += 2u) {
        let lamp = record_at(k);
        let power = record_at(k+1u);
        let ray = lamp.xyz-p;
        let d2 = dot(ray,ray);
        if d2 >= lamp.w*lamp.w {continue;}
        var stop_at = 0.999;
        if bounce.z > 0.0 {
            let cell = record_at(u32(bounce.y) + (k-u32(bounce.w))/2u);
            if cell.w > 0.0 && all(abs(lamp.xyz-cell.xyz) <= vec3(bounce.z)) {
                let inv = 1.0 / select(ray, vec3(0.000001), abs(ray) < vec3(0.000001));
                let near = min((cell.xyz-bounce.z-p)*inv,(cell.xyz+bounce.z-p)*inv);
                stop_at = min(stop_at,max(max(near.x,near.y),near.z));
            }
        }
        let shade = room_shadow(i+4u,u32(hi.w),p,ray,stop_at);
        if shade == PARTITION {continue;}
        let phase = globals.time*7.0 + lamp.x + lamp.z*3.0;
        let intensity = power.xyz*(1.0-power.w*(0.5+0.25*(sin(phase)+sin(phase*2.3))));
        let falloff = lighting::getDistanceAttenuation(max(d2,0.04),1.0/(lamp.w*lamp.w));
        // Isotropic flux is 4πI. Lambertian reflection divides by π once.
        incident += intensity*bounce.x*(falloff*d2*4.0/(walls+12.56637*d2));
        if shade != 0u {continue;}
        var angles = lighting::derive_lighting_input(n,surface.V,normalize(ray));
        let f = brdf.diffuse_color*lighting::Fd_Burley(&brdf,&angles)+lighting::specular(&brdf,&angles,rough,1.0);
        direct += f*intensity*(falloff*angles.NdotL);
    }
    let reflected = (direct + incident*brdf.diffuse_color)*view.exposure;
    return vec4(reflected*surface.diffuse_occlusion+emission,m.base_color.a);
}
