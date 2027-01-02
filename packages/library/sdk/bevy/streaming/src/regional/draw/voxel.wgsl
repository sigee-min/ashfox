// The shared indexed mesh only carries a quad ordinal. Bevy may allocate
// its vertices at a non-zero offset and compact instances differently per view.
// The view the clip transform already binds, in the prepass as well.
import bevy_pbr::render::mesh_view_bindings::view;
import bevy_pbr::render::{mesh_bindings::mesh, mesh_functions, view_transformations::position_world_to_clip};
@if(PREPASS_PIPELINE)
import bevy_pbr::prepass::io::VertexOutput;
@else
import bevy_pbr::render::forward_io::VertexOutput;

@if(ASHFOX_GROUND && MAY_DISCARD)
@group(3) @binding(110) var<uniform> wind: f32;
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

// @ashfox:generated-start cards
// Generated from packages/library/sdk/shader-core/cards.core.glsl (wgsl); do not edit.
// One integer mix of the world cell. Every choice below comes from it.
fn ashfoxCellHash(x: i32, y: i32, z: i32) -> u32 {
  var h: u32 = (u32(x) * 0x8da6b343u) ^ (u32(y) * 0xd8163841u) ^ (u32(z) * 0xcb1ab31fu);
  h = (h ^ (h >> 16u)) * 0x7feb352du;
  h = (h ^ (h >> 15u)) * 0x846ca68bu;
  return h ^ (h >> 16u);
}

// Least width, added width, spread, and jitter of a layout.
fn ashfoxCardSpread(kind: i32) -> vec4<f32> {
  if (kind == 0) { return vec4<f32>(0.72, 0.04, 1.0, 0.0); }
  if (kind == 1) { return vec4<f32>(0.97, 0.01, 0.0, 0.01); }
  return vec4<f32>(0.0, 0.0, 0.0, 0.0);
}

// Turn, offset, lean, and height of a card. An absent card has no height.
fn ashfoxCardPose(kind: i32, card: i32) -> vec4<f32> {
  if (kind == 0 && card == 0) { return vec4<f32>(0.125, 0.0, 0.0, 1.0); }
  if (kind == 0 && card == 1) { return vec4<f32>(-0.125, 0.0, 0.0, 1.0); }
  if (kind == 1 && card == 0) { return vec4<f32>(0.0, 0.07, 0.11, 1.0); }
  if (kind == 1 && card == 1) { return vec4<f32>(0.25, -0.09, -0.1, 0.84); }
  if (kind == 1 && card == 2) { return vec4<f32>(0.625, 0.11, 0.12, 0.72); }
  if (kind == 1 && card == 3) { return vec4<f32>(0.875, -0.05, -0.11, 0.92); }
  return vec4<f32>(0.0, 0.0, 0.0, 0.0);
}

// Any angle of the whole turn is equally likely.
fn ashfoxCellTurn(h: u32) -> f32 {
  return f32(h & 1023u) * (6.2831853 / 1024.0);
}

// The ground direction that the artwork of a card runs along.
fn ashfoxCardAlong(kind: i32, card: i32, h: u32) -> vec2<f32> {
  var loose: f32 = f32((h >> u32(19 + 3 * card)) & 7u) / 3.5 - 1.0;
  var angle: f32 = ashfoxCellTurn(h) + (ashfoxCardPose(kind, card).x + loose * ashfoxCardSpread(kind).w) * 6.2831853;
  return vec2<f32>(cos(angle), sin(angle));
}

// A corner of a card in the cell whose low corner is at. An absent card shrinks to one point.
// The point runs from the left of the artwork and up from the root. Crop is the empty share above
// it and standing how far its page lets plants stand. Swing is the most the wind moves a tip on
// each axis and sway where it is now.
fn ashfoxCardPoint(at: vec3<f32>, kind: i32, card: i32, h: u32, g: u32, point: vec2<f32>, crop: f32, standing: f32, swing: vec2<f32>, sway: vec2<f32>) -> vec3<f32> {
  var spread: vec4<f32> = ashfoxCardSpread(kind);
  var pose: vec4<f32> = ashfoxCardPose(kind, card);
  if (pose.w == 0.0) { return at; }
  // The cell only spreads where each plant ends, before its page gives way.
  var kept: f32 = smoothstep(0.0, 0.5 + 0.5 * f32(g >> 24u) / 255.0, standing);
  var pull: vec2<f32> = vec2<f32>(f32((g >> 8u) & 255u), f32((g >> 16u) & 255u)) / 255.0 * 2.0 - 1.0;
  var turned: f32 = ashfoxCellTurn(h);
  var width: f32 = spread.x + spread.y * (f32(g & 255u) / 255.0);
  // A plant that keeps to the centre fills its block instead. It widens as its cards turn away
  // from the sides of the block, so its span there stays the same, and leaves a margin.
  var fill: f32 = 1.0 - spread.z;
  var aside: f32 = abs(fract(turned / 0.7853982 + 0.5) - 0.5) * 0.7853982;
  width *= 1.0 + fill * (1.0 / cos(aside) - 1.0);
  var edge: vec2<f32> = vec2<f32>(0.025, 0.025) * fill;
  // The shift takes what the turned cards leave of the cell. The square root moves most shifts
  // toward the ends of that room.
  var reach: f32 = max(abs(cos(turned + 0.7853982)), abs(sin(turned + 0.7853982))) * width * 0.5;
  var room: vec2<f32> = vec2<f32>(0.5 - reach, 0.5 - reach);
  var shift: vec2<f32> = sign(pull) * sqrt(abs(pull)) * room * spread.z;
  var along: vec2<f32> = ashfoxCardAlong(kind, card, h);
  var face: vec2<f32> = vec2<f32>(-along.y, along.x);
  // Where one side has less room than the swing, the whole swing moves inward: the tip stays in
  // its cell and sways as far as every other.
  var inward: vec2<f32> = max(swing - room - shift, vec2<f32>(0.0, 0.0)) - max(swing - room + shift, vec2<f32>(0.0, 0.0));
  var mirror: f32 = select(1.0, -1.0, (h & 0x40000u) != 0u);
  var rise: f32 = point.y * min((0.85 + 0.3 * f32((h >> 10u) & 255u) / 255.0) * pose.w, 1.0 / max(1.0 - crop, 0.001));
  var bent: vec2<f32> = along * (point.x - 0.5) * width * mirror + face * (pose.y + pose.z * point.y) + (sway + inward) * point.y;
  var low: vec2<f32> = vec2<f32>(at.x, at.z);
  var foot: vec2<f32> = clamp(low + 0.5 + shift + bent * kept, low + edge, low + 1.0 - edge);
  return vec3<f32>(foot.x, at.y + rise * kept, foot.y);
}
// @ashfox:generated-end cards

// Signed 10-bit parts of a block from the cell centre, turned in quarters.
@if(!ASHFOX_GROUND && MAY_DISCARD)
fn sprig_point(word: u32, yaw: u32) -> vec3<f32> {
    return turn(vec3<f32>(vec3<i32>(vec3<u32>(word) << vec3<u32>(22u,12u,2u)) >> vec3<u32>(22u)) / 511.,yaw);
}
@if(!ASHFOX_GROUND && MAY_DISCARD)
fn sprig_normal(word: u32, yaw: u32) -> vec3<f32> {
    let e = vec2<f32>(vec2<i32>(vec2<u32>(word) << vec2<u32>(24u,16u)) >> vec2<u32>(24u)) / 127.;
    var n = vec3<f32>(e.x,1.-abs(e.x)-abs(e.y),e.y);
    if n.y < 0. {
        let fold = (1.-abs(n.zx)) * select(vec2<f32>(1.),vec2<f32>(-1.),n.xz < vec2<f32>(0.));
        n = vec3<f32>(fold.x,n.y,fold.y);
    }
    return turn(normalize(n),yaw);
}

fn voxel_tint(sample: u32) -> vec3<f32> {
    return vec3<f32>((vec3<u32>(sample) >> vec3<u32>(16u,18u,20u)) & vec3<u32>(3u));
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
    @if(!ASHFOX_GROUND && MAY_DISCARD)
    let sprig = bits >> 29u == 7u;
    @if(ASHFOX_GROUND || !MAY_DISCARD)
    const sprig = false;
    let back = select(0u,bits&8191u,bits>>30u==3u && !sprig);
    var lo = bits;
    var hi = cuts;
    if sprig {
        // It stands for one whole side of its cell, which gives its material and light.
        let at = ((bits & 15u) << 6u) | (((bits >> 8u) & 15u) << 16u) | (((bits >> 4u) & 15u) << 26u);
        let high = cuts & 1u;
        let side = (cuts >> 1u) & 3u;
        lo = (at + ((63u * high) << (10u * side))) | (side << 30u);
        hi = (cuts & 0xffe00000u) | (high << 20u) | 64575u;
    }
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
    var p = vec3<f32>(unpack_rank(rank.x,table),unpack_rank(rank.y,table),unpack_rank(rank.z,table));
    let material = pages[table + 64u + (hi >> 21u)];
    var uv = vec2<f32>(dot(p,tangent),-dot(p,across));
    let rotated = (material >> 31u) != 0u && !sprig;
    var handed = 1.;
    var lit = 1.;
    var local = vec4<f32>(turn(p,yaw),1.);
    var prior = local;
    @if(ASHFOX_GROUND && MAY_DISCARD)
    var plant_uv = vec2<f32>(0.);
    // The block top the plant stands on.
    @if(ASHFOX_GROUND && MAY_DISCARD)
    var stand = 0.;
    @if(ASHFOX_GROUND && MAY_DISCARD)
    let crossed = (material & 16384u) != 0u;
    @if(ASHFOX_GROUND && !MAY_DISCARD)
    const crossed = false;
    @if(ASHFOX_GROUND && MAY_DISCARD) {
        if crossed {
            // A positive side stands on the far plane of its cell.
            var at = low >> vec3<u32>(6u);
            at[axis] -= select(0u,1u,positive);
            let cell = vec3<i32>(vec3<u32>(pages[table-3u], pages[table-2u], pages[table-1u])) * 16
                + vec3<i32>(at);
            let h = ashfoxCellHash(cell.x,cell.y,cell.z);
            let g = ashfoxCellHash(cell.x+1,cell.y+1,cell.z+1);
            let bounds = plant_bounds[material & 255u];
            let kind = i32(bounds.w);
            let card = i32(select(0u,2u,positive) + axis / 2u);
            let v = select(0.,1.-bounds.y,corner >= 2u);
            let along_u = select(bounds.x,bounds.z,corner == 1u || corner == 2u);
            plant_uv = vec2<f32>(along_u,1.-v);
            let point = vec2<f32>(along_u,v);
            let standing = bitcast<f32>(pages[table - 4u]);
            let dir = ashfoxCardAlong(kind,card,h);
            tangent = vec3<f32>(dir.x,0.,dir.y);
            normal = vec3<f32>(0.,1.,0.);
            let phase = dot(vec2<f32>(cell.xz) + 0.5,vec2<f32>(0.53,0.37));
            let time = vec2<f32>(globals.time,globals.time-globals.delta_time);
            let wave = 0.65*sin(vec2<f32>(phase)-2.*time)+0.35*sin(vec2<f32>(3.*phase)+3.*time);
            let swing = vec2<f32>(0.09,0.035)*clamp(wind,0.,1.);
            let foot = vec3<f32>(at);
            stand = foot.y;
            local = vec4<f32>(ashfoxCardPoint(foot,kind,card,h,g,point,bounds.y,standing,swing,swing*wave.x),1.);
            prior = vec4<f32>(ashfoxCardPoint(foot,kind,card,h,g,point,bounds.y,standing,swing,swing*wave.y),1.);
        }
    }
    let model = mesh_functions::get_world_from_local(instance);
    @if(!ASHFOX_GROUND)
    if sprig || (material & 8192u) != 0u {
        if sprig {
            p = vec3<f32>(vec3<u32>(bits,bits>>8u,bits>>4u) & vec3<u32>(15u)) + 0.5;
            local = vec4<f32>(turn(p,yaw),1.);
        }
        let eye = view.world_position - (model*local).xyz;
        let near = 1. - smoothstep(bitcast<f32>(pages[2]),bitcast<f32>(pages[3]),length(eye));
        lit = mix(bitcast<f32>(pages[1]),bitcast<f32>(pages[0]),near);
        @if(MAY_DISCARD)
        if sprig {
            let quarter = ((bits >> 24u) + yaw) & 3u;
            let row = ((bits >> 12u) & 2047u) * 8u;
            let wing = (bits >> 23u) & 1u;
            let root = sprig_point(pages[row+wing],quarter);
            let side = sprig_point(pages[row+wing+1u],quarter) - root;
            let up = sprig_point(pages[row+wing+3u],quarter) - root;
            // One winding faces every eye, so no pass draws or lights a back side.
            let front = (model*vec4<f32>(cross(side,up),0.)).xyz;
            let parallel = view.clip_from_view[3][3] == 1.;
            let toward = select(eye-(model*vec4<f32>(root,0.)).xyz,view.world_from_view[2].xyz,parallel);
            let k = select(corner,(4u-corner)&3u,dot(front,toward) < 0.);
            let tip = select(0u,1u,k > 1u);
            let column = wing + select(0u,1u,k == 1u || k == 2u);
            var offset = sprig_point(pages[row+column+3u*tip],quarter);
            if ((bits >> 26u) & 3u) == 0u { offset *= near; }
            local = vec4<f32>(local.xyz+offset,1.);
            normal = sprig_normal(pages[row+6u] >> (16u*tip),quarter);
            tangent = normalize(side-normal*dot(side,normal));
            handed = select(1.,-1.,dot(cross(normal,tangent),up) < 0.);
            uv = vec2<f32>(f32(column)*0.5,1.-f32(tip))*0.99 + 0.005;
            lit = f32((pages[row+7u] >> (8u*tip)) & 255u) / 255.;
            out.world_position = flora_position(model,local,0.65*f32(tip),globals.time);
            @if(PREPASS_PIPELINE && MOTION_VECTOR_PREPASS) {
                out.previous_world_position = flora_position(mesh_functions::get_previous_world_from_local(instance),local,0.65*f32(tip),globals.time-globals.delta_time);
            }
        }
    }
    if !sprig { out.world_position = mesh_functions::mesh_position_local_to_world(model,local); }
    out.position = position_world_to_clip(out.world_position.xyz);
    @if(!PREPASS_PIPELINE || NORMAL_PREPASS_OR_DEFERRED_PREPASS) {
        // A sprig is turned already, with the quarter of its own growth.
        let facing = select(yaw,0u,sprig);
        out.world_normal = mesh_functions::mesh_normal_local_to_world(turn(normal,facing),instance);
        @if(VERTEX_TANGENTS) {
            let t = turn(select(tangent,across,rotated),facing);
            out.world_tangent = mesh_functions::mesh_tangent_local_to_world(model,vec4<f32>(t,handed),instance);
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
                // The block top it stands on and a block's height.
                @if(!PREPASS_PIPELINE)
                { out.world_tangent = vec4<f32>(mesh_functions::mesh_position_local_to_world(model,vec4<f32>(local.x,stand,local.z,1.)).y,model[1].y,0.,0.); }
            }
        }
    }
    @if(!ASHFOX_GROUND) {
        out.uv = select(uv,vec2<f32>(-uv.y,uv.x),rotated);
        // A greedy face can span several independently switched cells.
        // The fragment resolves UV1.x after choosing its receiving room.
        out.uv_b.y = f32(face) - 0.49*(1.-lit);
        var shade_point = p;
        @if(ASHFOX_CORNERS) {
            shade_point = vec3<f32>(visibility*lit);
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
        if !sprig { out.previous_world_position = mesh_functions::get_previous_world_from_local(instance)*prior; }
    }
    @if(VERTEX_OUTPUT_INSTANCE_INDEX)
    out.instance_index = instance;
    @if(VISIBILITY_RANGE_DITHER)
    out.visibility_range_dither = mesh_functions::get_visibility_range_dither_level(instance,model[3]);
    return out;
}
