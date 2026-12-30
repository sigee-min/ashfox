// A greedy face spans several cells. Select its owning cell before interpolating
// the four contact samples on the same diagonal used by the static baker.
@if(ASHFOX_VOXEL_PAGES)
@group(3) @binding(109) var<storage, read> voxel_pages: array<u32>;

@if(ASHFOX_VOXEL_PAGES)
fn voxel_fixture(room: u32, point: vec3<f32>, normal: vec3<f32>) -> f32 {
    if room == layers.room_end { return 0.; }
    let header = record_at(room + 2u);
    let p = point - normal * (header.z * 0.001);
    for (var j = u32(header.y); j < u32(header.w); j++) {
        let cell = record_at(j);
        if abs(cell.w) == 1. && all(abs(p-cell.xyz) < vec3(header.z)) { return cell.w; }
    }
    return 0.;
}

@if(ASHFOX_VOXEL_PAGES)
fn voxel_visibility(tag: u32, point: vec3<f32>, face: u32, fixture: bool) -> vec4<f32> {
    let axis = face >> 1u;
    let sign = select(-1.,1.,(face & 1u) != 0u);
    var normal = vec3<f32>(0.);
    normal[axis] = sign;
    let cell = clamp(floor(point - normal * 0.0001),vec3<f32>(0.),vec3<f32>(15.));
    let i = u32(cell.x + cell.z * 16. + cell.y * 256.);
    let start = voxel_pages[tag + 3u] & 1073741823u;
    let pair = voxel_pages[start + face * 2048u + i / 2u];
    let sample = pair >> (16u * (i & 1u));
    let sky = f32(sample & 254u) / 254.;
    // Only fixtures need the cover bit stored in the downward rain slot.
    let down = 2u;
    var cover = 0.;
    if fixture {
        let bottom = voxel_pages[start + down * 2048u + i / 2u];
        cover = f32((bottom >> (16u * (i & 1u))) & 1u);
    }
    let rain = select(f32(sample & 1u), 0., face == down);
    let ao = vec4<f32>((vec4<u32>(sample) >> vec4<u32>(8u,10u,12u,14u)) & vec4<u32>(3u));
    var tangent = vec3<f32>(0.);
    tangent[select(0u,2u,axis == 0u)] = select(select(1.,sign,axis == 2u),-sign,axis == 0u);
    let local = point - cell - 0.5;
    let st = saturate(vec2<f32>(dot(local,tangent),dot(local,cross(normal,tangent))) + 0.5);
    let flip = ao.x + ao.z > ao.y + ao.w;
    let u = select(st.x, 1. - st.x, flip);
    let shade = round(255. * (1. - select(ao,ao.yxwz,flip) * (0.65 / 3.))) / 255.;
    let visibility = mix(shade.x,shade.y,u) + (shade.w-shade.x)*st.y
        + (shade.x+shade.z-shade.y-shade.w)*min(u,st.y);
    return vec4<f32>(visibility, rain, sky, cover);
}
