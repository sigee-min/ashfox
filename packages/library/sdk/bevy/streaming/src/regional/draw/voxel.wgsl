// The shared indexed mesh only carries a quad ordinal. Bevy may allocate
// its vertices at a non-zero offset and compact instances differently per view.
@if(ASHFOX_GROUND && MAY_DISCARD && PREPASS_PIPELINE)
import bevy_render::globals::Globals;
@if(ASHFOX_GROUND && MAY_DISCARD && !PREPASS_PIPELINE)
import bevy_pbr::render::mesh_view_bindings::globals;
// The view the clip transform already binds, in the prepass as well.
@if(ASHFOX_GROUND && MAY_DISCARD)
import bevy_pbr::render::mesh_view_bindings::view;
import bevy_pbr::render::{mesh_bindings::mesh, mesh_functions, view_transformations::position_world_to_clip};
@if(PREPASS_PIPELINE)
import bevy_pbr::prepass::io::VertexOutput;
@else
import bevy_pbr::render::forward_io::VertexOutput;

@if(ASHFOX_GROUND && MAY_DISCARD && PREPASS_PIPELINE)
@group(0) @binding(1) var<uniform> globals: Globals;
// x: wind strength, y: blocks along a finest tile.
@if(ASHFOX_GROUND && MAY_DISCARD)
@group(3) @binding(110) var<uniform> plants: vec4<f32>;
@if(ASHFOX_GROUND && MAY_DISCARD)
@group(3) @binding(111) var<uniform> plant_bounds: array<vec4<f32>,255>;

@group(3) @binding(109) var<storage, read> pages: array<u32>;

fn unpack_rank(rank: u32, table: u32) -> f32 {
    return f32(rank >> 6u) + bitcast<f32>(pages[table + (rank & 63u)]);
}

fn turn(p: vec3<f32>, yaw: u32) -> vec3<f32> {
    let q = select(p, vec3<f32>(-p.z,p.y,p.x), (yaw & 1u) != 0u);
    return select(q, vec3<f32>(-q.x,q.y,-q.z), yaw >= 2u);
}

// One integer mix of the world cell, shared with the other renderer.
@if(ASHFOX_GROUND && MAY_DISCARD)
fn plant_hash(c: vec3<u32>) -> u32 {
    var h = (c.x * 0x8da6b343u) ^ (c.y * 0xd8163841u) ^ (c.z * 0xcb1ab31fu);
    h = (h ^ (h >> 16u)) * 0x7feb352du;
    h = (h ^ (h >> 15u)) * 0x846ca68bu;
    return h ^ (h >> 16u);
}

// What is left of the plants of one parent square before it gives way.
@if(ASHFOX_GROUND && MAY_DISCARD)
fn square_kept(square: vec2<f32>, at: f32, eye: vec2<f32>, side: f32) -> f32 {
    let away = max(max(square - eye, eye - square - side), vec2<f32>(0.));
    return 1. - smoothstep(0.75 * at, at, max(away.x, away.y));
}

// A plant near a side also follows the square across it, so a shared side and
// corner have one value for every page that meets there.
@if(ASHFOX_GROUND && MAY_DISCARD)
fn plant_kept(root: vec2<f32>, eye: vec2<f32>, at: vec4<f32>, side: f32) -> f32 {
    let square = floor(root / side) * side;
    let local = root - square;
    let other = square + (step(vec2<f32>(side * 0.5), local) * 2. - 1.) * side;
    let gap = min(local, side - local);
    let near = mix(vec3<f32>(
        square_kept(vec2<f32>(other.x, square.y), at.y, eye, side),
        square_kept(vec2<f32>(square.x, other.y), at.z, eye, side),
        square_kept(other, at.w, eye, side),
    ), vec3<f32>(1.), smoothstep(vec3<f32>(0.), vec3<f32>(16.), vec3<f32>(gap, max(gap.x, gap.y))));
    return min(square_kept(square, at.x, eye, side), min(near.x, min(near.y, near.z)));
}

fn voxel_tint(sample: u32) -> vec3<f32> {
    return vec3<f32>((vec3<u32>(sample) >> vec3<u32>(16u,18u,20u)) & vec3<u32>(3u));
}

fn voxel_bank(shore: u32, p: vec3<f32>, scale: f32, origin: f32) -> vec2<f32> {
    let tick = vec2<u32>(round(p.xz));
    let bank = pages[shore + tick.x + 17u * tick.y];
    let coverage = f32(bank & 1u);
    let height = f32(bitcast<i32>(bank) >> 1u) * 0.5 * scale + origin;
    return vec2<f32>(height * coverage, coverage);
}

@vertex
fn vertex(@builtin(instance_index) instance: u32, @builtin(vertex_index) index: u32,
          @location(0) packed: u32) -> VertexOutput {
    @if(PREPASS_PIPELINE)
    let quad = packed & 2097151u;
    @else
    let quad = packed;
    var out: VertexOutput;
    let tag = mesh_functions::get_tag(instance);
    let head = tag;
    if quad >= pages[head] {
        out.position = vec4<f32>(0.,0.,0.,1.);
        return out;
    }
    let start = pages[head + 1u] + quad * 2u;
    let table = pages[head + 2u];
    let info = pages[head + 3u];
    let yaw = info >> 30u;
    let bits = pages[start];
    let cuts = pages[start+1u];
    let back = select(0u,bits&8191u,bits>>30u==3u);
    var lo = bits;
    var hi = cuts;
    if back != 0u {
        lo = pages[start - 2u * back];
        hi = pages[start - 2u * back + 1u];
    }
    let axis = lo >> 30u;
    let positive = (hi & 1048576u) != 0u;
    let u = select(0u, 2u, axis == 0u);
    let v = 3u - axis - u;
    var normal = vec3<f32>(0.);
    normal[axis] = select(-1., 1., positive);
    var tangent = vec3<f32>(0.);
    tangent[u] = select(1.,-1.,(axis == 0u && positive) || (axis == 2u && !positive));
    let across = cross(normal,tangent);
    let corner = (index - mesh[instance].first_vertex_index) & 3u;
    var low = (vec3<u32>(lo) >> vec3<u32>(0u,10u,20u)) & vec3<u32>(1023u);
    low[axis] += select(0u,1u,positive);
    var rank = low;
    let side = (bits >> 13u) & 3u;
    let along = select(v,u,side < 2u);
    let w = (hi & 1023u) + 1u;
    let h = ((hi >> 10u) & 1023u) + 1u;
    let end = select(h,w,side < 2u);
    rank[u] += select(0u,w,(corner == 1u || corner == 2u) == (tangent[u] > 0.));
    rank[v] += select(0u,h,(corner >= 2u) == (across[v] > 0.));
    if back != 0u {
        let fixed_axis = select(u,v,side < 2u);
        let forward = ((axis == 2u) == positive) == (side == 0u || side == 3u);
        let k = select((4u-corner)&3u,corner,forward);
        let second = (cuts >> 10u) & 1023u;
        rank[fixed_axis] = low[fixed_axis] + select(0u,select(w,h,side < 2u),(side & 1u) != 0u);
        let offsets = vec4<u32>(end,(bits>>15u)&1023u,cuts&1023u,select(end,second,second!=0u));
        rank[along] = low[along] + offsets[k];
    }
    @if(PREPASS_PIPELINE) {
        if (packed >> 31u) != 0u {
            // Intersect the actual corners, including rim offsets, with the generating cell.
            let cell = ((vec2<u32>(packed) >> vec2<u32>(21u,26u)) & vec2<u32>(31u)) * 64u;
            rank[u] = clamp(rank[u],cell.x,cell.x+64u);
            rank[v] = clamp(rank[v],cell.y,cell.y+64u);
        }
    }
    let p = vec3<f32>(unpack_rank(rank.x,table),unpack_rank(rank.y,table),unpack_rank(rank.z,table));
    let material = pages[table + 64u + (hi >> 21u)];
    let uv = vec2<f32>(dot(p,tangent),-dot(p,across));
    let rotated = (material >> 31u) != 0u;
    var local = vec4<f32>(turn(p,yaw),1.);
    var prior = local;
    @if(ASHFOX_GROUND && MAY_DISCARD)
    var plant_uv = vec2<f32>(0.);
    @if(ASHFOX_GROUND && MAY_DISCARD)
    let crossed = (material & 16384u) != 0u;
    @if(ASHFOX_GROUND && !MAY_DISCARD)
    const crossed = false;
    @if(ASHFOX_GROUND && MAY_DISCARD) {
        if crossed {
            let cell = vec3<i32>(vec3<u32>(pages[table-8u], pages[table-7u], pages[table-6u])) * 16
                + vec3<i32>(low >> vec3<u32>(6u));
            let h = plant_hash(vec3<u32>(cell));
            let g = plant_hash(vec3<u32>(cell) + 1u);
            let bytes = vec4<f32>((vec4<u32>(g) >> vec4<u32>(0u,8u,16u,24u)) & vec4<u32>(255u)) / 255.;
            // Turns stay near the quarters, where the planes reach least and the shift has room.
            let turned = f32((h >> 8u) & 3u) * 1.5707963 + (f32(h & 255u) / 255. - 0.5) * 0.418879;
            let width = 0.72 + 0.04 * bytes.x;
            // The shift takes what the turned planes and the strongest wind leave of the cell.
            let reach = max(abs(cos(turned + 0.7853982)), abs(sin(turned + 0.7853982))) * width * 0.5;
            let sway_max = vec2<f32>(0.09,0.035);
            let room = min(vec2<f32>((1. - width) * 0.5), vec2<f32>(0.5 - reach) - sway_max);
            // The square root moves most shifts toward the ends of the room.
            let pull = bytes.yz * 2. - 1.;
            let root = vec2<f32>(low.xz >> vec2<u32>(6u)) + 0.5 + sign(pull) * sqrt(abs(pull)) * room;
            let angle = turned + select(-0.7853982,0.7853982,axis == 0u);
            let dir = vec2<f32>(cos(angle),sin(angle));
            let bounds = plant_bounds[material & 255u];
            let v = select(0.,1.-bounds.y,corner >= 2u);
            let along_u = select(bounds.x,bounds.z,corner == 1u || corner == 2u);
            plant_uv = vec2<f32>(along_u,1.-v);
            // Shrink to nothing where the parent tile takes this page over.
            let model = mesh_functions::get_world_from_local(instance);
            let meters = length(model[0].xyz);
            let foot = mesh_functions::mesh_position_local_to_world(model,vec4<f32>(vec3<f32>(low >> vec3<u32>(6u)) + 0.5,1.));
            let eye = vec2<f32>(cell.xz) + 0.5 + (view.world_position.xz - foot.xz) / meters;
            let switches = bitcast<vec4<f32>>(vec4<u32>(pages[table-5u], pages[table-4u], pages[table-3u], pages[table-2u]));
            let kept = plant_kept(vec2<f32>(cell.xz) + 0.5, eye, switches, 2. * plants.y);
            let rise = v * min(0.85 + 0.3 * f32((h >> 10u) & 255u) / 255., 1. / max(1. - bounds.y, 0.001));
            tangent = vec3<f32>(dir.x,0.,dir.y);
            normal = vec3<f32>(0.,1.,0.);
            let phase = dot(vec2<f32>(cell.xz) + 0.5,vec2<f32>(0.53,0.37));
            let time = vec2<f32>(globals.time,globals.time-globals.delta_time);
            let wave = 0.65*sin(vec2<f32>(phase)-2.*time)+0.35*sin(vec2<f32>(3.*phase)+3.*time);
            let sway = sway_max*clamp(plants.x,0.,1.)*v*kept;
            let mirror = select(1.,-1.,(h & 0x40000u) != 0u);
            let base = root + dir*(along_u-0.5)*width*mirror;
            let now = base+sway*wave.x;
            let last = base+sway*wave.y;
            let y = f32(low.y >> 6u) + rise*kept;
            local = vec4<f32>(now.x,y,now.y,1.);
            prior = vec4<f32>(last.x,y,last.y,1.);
        }
    }
    let model = mesh_functions::get_world_from_local(instance);
    out.world_position = mesh_functions::mesh_position_local_to_world(model,local);
    out.position = position_world_to_clip(out.world_position.xyz);
    @if(!PREPASS_PIPELINE || NORMAL_PREPASS_OR_DEFERRED_PREPASS) {
        out.world_normal = mesh_functions::mesh_normal_local_to_world(turn(normal,yaw),instance);
        @if(VERTEX_TANGENTS) {
            let t = turn(select(tangent,across,rotated),yaw);
            out.world_tangent = mesh_functions::mesh_tangent_local_to_world(model,vec4<f32>(t,1.),instance);
        }
    }
    let layer = material & 255u;
    let face = axis*2u + select(0u,1u,positive);
    let base = info & 1073741823u;
    var visibility = 1.;
    @if(ASHFOX_CORNERS) {
        let slot = base + 4u * (quad-back) + select(0u,1u,rank[u]==low[u]+w) + select(0u,2u,rank[v]==low[v]+h);
        let a = pages[slot];
        var b = a;
        var weight = 0.;
        var left = p;
        var right = p;
        if back != 0u && rank[along] != low[along] && rank[along] != low[along]+end {
            b = pages[slot + select(2u,1u,side < 2u)];
            left[along] = unpack_rank(low[along],table);
            right[along] = unpack_rank(low[along]+end,table);
            weight = (p[along]-left[along])/(right[along]-left[along]);
        }
        let samples = vec2<u32>(a,b);
        let sky = vec2<f32>(samples & vec2<u32>(255u)) / 255.;
        let contact = 1. - vec2<f32>((samples >> vec2<u32>(22u)) & vec2<u32>(3u)) * 0.2;
        visibility = mix(contact.x*sky.x,contact.y*sky.y,weight);
        @if(ASHFOX_GROUND) {
            @if(!PREPASS_PIPELINE) {
                if !crossed {
                    let shore = pages[table - 1u];
                    let a_bank = voxel_bank(shore,left,model[1].y,model[3].y);
                    var bank = a_bank;
                    if weight != 0. {
                        bank = mix(a_bank,voxel_bank(shore,right,model[1].y,model[3].y),weight);
                    }
                    out.world_tangent = vec4<f32>(bank,0.,0.);
                }
            }
            let exposure = vec2<f32>((samples >> vec2<u32>(8u)) & vec2<u32>(1u));
            out.uv = mix(vec2<f32>(sky.x,exposure.x),vec2<f32>(sky.y,exposure.y),weight);
            out.uv_b = vec2<f32>((0.5 + mix(contact.x,contact.y,weight) * 15.) / 16.,f32((layer << 8u) | ((material >> 8u) & 128u)));
            let tint = mix(voxel_tint(a),voxel_tint(b),weight);
            out.color = vec4<f32>(1. + tint*0.175,0.);
            @if(MAY_DISCARD)
            if crossed {
                // Sky access and baked tint; the layer and the support it stands on.
                out.color = vec4<f32>(out.uv.x,out.color.rgb);
                out.uv = plant_uv;
                out.uv_b = vec2<f32>(-1.,f32((layer << 8u) | ((material >> 16u) & 255u)));
                // The block top it stands on, where the ground bank height is otherwise.
                @if(!PREPASS_PIPELINE)
                { out.world_tangent = vec4<f32>(mesh_functions::mesh_position_local_to_world(model,vec4<f32>(local.x,f32(low.y >> 6u),local.z,1.)).y,0.,0.,0.); }
            }
        }
    }
    @if(!ASHFOX_GROUND) {
        out.uv = select(uv,vec2<f32>(-uv.y,uv.x),rotated);
        // A greedy face can span several independently switched cells.
        // The fragment resolves UV1.x after choosing its receiving room.
        out.uv_b.y = f32(face);
        var shade_point = p;
        @if(ASHFOX_CORNERS) {
            shade_point = vec3<f32>(visibility);
        }
        if (material & 1073741824u) != 0u {
            let srgb = vec3<f32>((vec3<u32>(material) >> vec3<u32>(16u,8u,0u)) & vec3<u32>(255u)) / 255.;
            shade_point = visibility * max(vec3<f32>(0.01),select(pow((srgb + 0.055) / 1.055,vec3<f32>(2.4)),srgb / 12.92,srgb <= vec3<f32>(0.04045)));
        }
        out.color = vec4<f32>(shade_point,f32(layer) / 255.);
    }
    @if(PREPASS_PIPELINE && UNCLIPPED_DEPTH_ORTHO_EMULATION) {
        out.unclipped_depth = out.position.z;
        out.position.z = min(out.position.z,1.);
    }
    @if(PREPASS_PIPELINE && MOTION_VECTOR_PREPASS) {
        out.previous_world_position = mesh_functions::get_previous_world_from_local(instance)*prior;
    }
    @if(VERTEX_OUTPUT_INSTANCE_INDEX)
    out.instance_index = instance;
    @if(VISIBILITY_RANGE_DITHER)
    out.visibility_range_dither = mesh_functions::get_visibility_range_dither_level(instance,model[3]);
    return out;
}
