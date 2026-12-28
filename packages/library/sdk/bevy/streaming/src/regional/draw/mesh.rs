//! The mesh section of a tile as Bevy meshes. The pack already holds every attribute: this moves
//! ground codes into integer vertex inputs. Water uses native mesh attributes.

use ashfox_bevy_foundation::regional::{
    RegionalClosing, RegionalDecoration, RegionalTileRecord, TileKey,
};
use ashfox_bevy_foundation::{GlbDecodeLimits, glb::QuantizedGlb};
use bevy::asset::RenderAssetUsages;
use bevy::camera::primitives::Aabb;
use bevy::math::{DVec3, Vec3};
use bevy::mesh::{
    Indices, Mesh, MeshVertexAttribute as Attribute, PrimitiveTopology,
    VertexAttributeValues as Values,
};
use bevy::render::render_resource::VertexFormat;
use serde_json::Value;

// 16 bytes. Grid.w holds the axis, level and layer. Surface.y holds the bank height.
pub(super) const GRID: Attribute = Attribute::new("Grid", 100, VertexFormat::Sint16x4);
pub(super) const SURFACE: Attribute = Attribute::new("Surface", 101, VertexFormat::Uint16x2);
pub(super) const LIGHT: Attribute = Attribute::new("Light", 102, VertexFormat::Uint8x4);

/// Rebase horizontal half-column ticks into the page before measuring its bounds.
pub(super) fn rebase(grid: &mut [[i16; 4]], scale: Vec3, [dx, dz]: [i64; 2]) -> Aabb {
    for [x, _, z, _] in &mut *grid {
        *x = (i64::from(*x) + dx) as i16;
        *z = (i64::from(*z) + dz) as i16;
    }
    let points = grid.iter().map(|&[x, y, z, _]| {
        let p = Vec3::new(f32::from(x), f32::from(y), f32::from(z));
        (p / 32767.0).max(Vec3::NEG_ONE) * scale
    });
    Aabb::enclosing(points).unwrap_or_default()
}

/// The meshes of one tile.
pub(crate) struct TileMeshes {
    /// Where the vertices are measured from, in metres.
    pub(crate) origin: DVec3,
    pub(super) scale: Vec3,
    /// The ground that is always drawn.
    pub(crate) terrain: Option<Mesh>,
    pub(crate) closing: Vec<(TileKey, u32)>,
    pub(crate) water: Option<Mesh>,
    /// Small plants of a finest tile, each kind with its cells.
    pub(crate) plants: Vec<RegionalDecoration>,
}

fn bad(what: &str) -> String {
    format!("tile mesh: {what}")
}

fn axis(normal: &[u8]) -> Option<u8> {
    match normal {
        [127, 0, 0] => Some(0),
        [129, 0, 0] => Some(1),
        [0, 127, 0] => Some(2),
        [0, 129, 0] => Some(3),
        [0, 0, 127] => Some(4),
        [0, 0, 129] => Some(5),
        _ => None,
    }
}

fn mesh(
    glb: &QuantizedGlb,
    primitive: &Value,
    scale: Vec3,
    ground: Option<u32>,
    bodies: usize,
) -> Option<Mesh> {
    let a = &primitive["attributes"];
    let positions = glb
        .elements(&a["POSITION"], 5122, 3, true)?
        .map(|p| [0, 2, 4].map(|i| i16::from_le_bytes([p[i], p[i + 1]])));
    let normals = glb.elements(&a["NORMAL"], 5120, 3, true)?;
    let count = positions.len();
    if count == 0 || normals.len() != count {
        return None;
    }
    let id = &primitive["indices"];
    let kind = glb.document()["accessors"].get(id.as_u64()? as usize)?["componentType"].as_u64()?;
    let elements = glb.elements(id, kind, 1, false)?;
    if elements.len() == 0 || !elements.len().is_multiple_of(3) {
        return None;
    }
    let indices = match kind {
        5121 => Indices::U16(elements.map(|i| u16::from(i[0])).collect()),
        5123 => Indices::U16(elements.map(|i| u16::from_le_bytes([i[0], i[1]])).collect()),
        5125 => Indices::U32(
            elements
                .map(|i| u32::from_le_bytes([i[0], i[1], i[2], i[3]]))
                .collect(),
        ),
        _ => return None,
    };
    let mut mesh = Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD,
    );
    mesh.insert_indices(indices);
    let Some(level) = ground else {
        let points: Vec<_> = positions
            .map(|p| {
                let local = p.map(|x| (f32::from(x) / 32767.).max(-1.));
                (Vec3::from_array(local) * scale).to_array()
            })
            .collect();
        let faces: Vec<_> = normals
            .map(|n| [0, 1, 2].map(|i| (f32::from(n[i] as i8) / 127.).max(-1.)))
            .collect();
        // The native PBR path requires the primary UV alongside the secondary water channel.
        let primary = &a["TEXCOORD_0"];
        let accessor = glb.document()["accessors"].get(primary.as_u64()? as usize)?;
        let normalized = accessor["normalized"] == true;
        let unit = if normalized { 65535. } else { 1. };
        let planar = glb.elements(primary, 5123, 2, normalized)?;
        let uv = glb.elements(&a["TEXCOORD_1"], 5126, 2, false)?;
        let depth = glb.elements(&a["_WATER_DEPTH"], 5126, 1, false)?;
        let masks = glb.elements(&a["_WATER_CASCADE"], 5126, 3, false)?;
        if [planar.len(), uv.len(), depth.len(), masks.len()] != [count; 4] {
            return None;
        }
        let mut currents = Vec::with_capacity(count);
        let mut channels = Vec::with_capacity(count);
        let float = |v: &[u8], i: usize| f32::from_le_bytes(v[i..i + 4].try_into().unwrap());
        let mut surface = Vec::with_capacity(count);
        for (((u, d), c), st) in uv.zip(depth).zip(masks).zip(planar) {
            let heading = float(u, 0);
            let slot = float(u, 4) * 255.;
            let packed = float(d, 0);
            let cascade = [0, 4, 8].map(|i| float(c, i));
            if !(0.0..=1.0).contains(&heading)
                || !slot.is_finite()
                || slot < 0.
                || slot.round() as usize >= bodies
                || (slot - slot.round()).abs() > 0.0001
                || !packed.is_finite()
                || packed < 0.
                || !cascade.iter().all(|v| (0.0..=1.0).contains(v))
            {
                return None;
            }
            currents.push([heading, slot.round()]);
            // Split the marine fraction before interpolation across unequal depths.
            // On a fall the pair is whole metres and 1/64 m ticks along the sheet.
            let metres = f32::from(u16::from_le_bytes([st[0], st[1]])) / unit;
            let ticks = f32::from(u16::from_le_bytes([st[2], st[3]])) / unit;
            let distance = if cascade[1] > 0. {
                metres + ticks / 64.
            } else {
                metres / 64.
            };
            surface.push([distance, packed.fract()]);
            channels.push([packed.floor(), cascade[0], cascade[1], cascade[2]]);
        }
        let mut first = 0.;
        for (i, index) in mesh.indices()?.iter().enumerate() {
            let body = currents.get(index)?[1];
            if i % 3 == 0 {
                first = body
            } else if first != body {
                return None;
            }
        }
        // A float holds three bytes exactly. Above the body slot store the
        // complements of sky and rain so an ordinary slot means open sky.
        if let Some(id) = a.get("_SKY_EDGE") {
            let bytes = glb.elements(id, 5121, 4, true)?;
            if bytes.len() != count {
                return None;
            }
            for (flow, sky) in currents.iter_mut().zip(bytes) {
                flow[1] += f32::from(!u16::from_le_bytes([sky[0], sky[1]])) * 256.;
            }
        }
        mesh.insert_attribute(Mesh::ATTRIBUTE_UV_0, surface);
        mesh.insert_attribute(Mesh::ATTRIBUTE_UV_1, currents);
        mesh.insert_attribute(Mesh::ATTRIBUTE_COLOR, channels);
        mesh.insert_attribute(Mesh::ATTRIBUTE_POSITION, points);
        mesh.insert_attribute(Mesh::ATTRIBUTE_NORMAL, faces);
        return Some(mesh);
    };
    let across = scale.y * (1u32.checked_shl(level)? as f32);
    if scale.x != across || scale.z != across {
        return None;
    }
    let mut pattern = glb.elements(&a["TEXCOORD_0"], 5123, 2, false)?;
    let surface = glb.elements(&a["TEXCOORD_1"], 5123, 2, true)?;
    let sky = glb.elements(&a["_SKY_EDGE"], 5121, 4, true)?;
    let light = glb.elements(&a["_LIGHT_ST"], 5121, 4, false)?;
    if [pattern.len(), surface.len(), sky.len(), light.len()] != [count; 4] {
        return None;
    }
    let mut grid = Vec::with_capacity(count);
    let mut params = Vec::with_capacity(count);
    let mut lamps = Vec::with_capacity(count);
    for (((([x, y, z], n), uv), s), l) in positions.zip(normals).zip(surface).zip(sky).zip(light) {
        if uv[2] != uv[3] {
            return None;
        }
        let flags = i16::from_le_bytes([axis(n)? | ((level as u8) << 3), uv[2]]);
        grid.push([x.max(-32767), y, z.max(-32767), flags]);
        // The contact ramp lands on multiples of 1/32. Its high byte leaves room
        // for the fractional part of V, in 1/256 m, without growing the vertex.
        let contact = u16::from_le_bytes([uv[0], uv[1]]).saturating_add(128) & 0xff00;
        params.push([contact | u16::from(pattern.next()?[2]), 0]);
        lamps.push([s[0], s[1], l[0], l[1]]);
    }
    mesh.insert_attribute(GRID, Values::Sint16x4(grid));
    mesh.insert_attribute(SURFACE, Values::Uint16x2(params));
    mesh.insert_attribute(LIGHT, Values::Uint8x4(lamps));
    Some(mesh)
}

fn vector(value: &Value, absent: f64) -> DVec3 {
    let axis = |at: usize| value[at].as_f64().unwrap_or(absent);
    DVec3::new(axis(0), axis(1), axis(2))
}

fn closing_runs(
    key: TileKey,
    mesh: &Mesh,
    closing: &RegionalClosing,
) -> Result<Vec<(TileKey, u32)>, String> {
    let mut end = mesh.indices().unwrap().len();
    let mut sides = Vec::new();
    for (range, [dx, dz]) in closing.sides().into_iter().rev() {
        if range.count == 0 {
            continue;
        }
        if range.first as usize + range.count as usize != end || !range.count.is_multiple_of(3) {
            return Err(bad("closing walls do not end the ground"));
        }
        end = range.first as usize;
        let x = key.x.checked_add(dx).ok_or_else(|| bad("invalid wall x"))?;
        let z = key.z.checked_add(dz).ok_or_else(|| bad("invalid wall z"))?;
        sides.push((TileKey::new(key.level, x, z), range.count));
    }
    sides.reverse();
    Ok(sides)
}

/// The two primitives share the tile transform. Keep the local water height at
/// touching corners so a tall wall dries above the band, even on a stepped river.
pub(super) fn water_heights(
    water: Option<&Mesh>,
    scale: Vec3,
) -> std::collections::HashMap<(i32, i32), i32> {
    let mut heights = std::collections::HashMap::new();
    if let Some(water) = water
        && let Some(Values::Float32x3(points)) = water.attribute(Mesh::ATTRIBUTE_POSITION)
        && let Some(Values::Float32x3(normals)) = water.attribute(Mesh::ATTRIBUTE_NORMAL)
    {
        for (p, n) in points.iter().zip(normals) {
            if n[1] < 0.95 {
                continue;
            }
            let [x, y, z] = (Vec3::from(*p) / scale * 32767.)
                .round()
                .as_ivec3()
                .to_array();
            heights
                .entry((x, z))
                .and_modify(|h: &mut i32| *h = (*h).max(y))
                .or_insert(y);
        }
    }
    heights
}

fn bank_heights(ground: &mut Mesh, water: Option<&Mesh>, scale: Vec3) {
    let heights = water_heights(water, scale);
    if heights.is_empty() {
        return;
    }
    let Some(Values::Uint16x2(mut params)) = ground.remove_attribute(SURFACE) else {
        unreachable!()
    };
    let Some(Values::Sint16x4(grid)) = ground.attribute(GRID) else {
        unreachable!()
    };
    for (&[x, _, z, _], pair) in grid.iter().zip(&mut params) {
        let key = (i32::from(x), i32::from(z));
        // SNORM maps both negative endpoints to -32767, leaving zero for dry corners.
        if let Some(y) = heights.get(&key) {
            pair[1] = (y + 32768) as u16;
        }
    }
    ground.insert_attribute(SURFACE, Values::Uint16x2(params));
}

/// Reads the mesh section. The level gives the horizontal grid step.
pub(crate) fn read_meshes(
    bytes: &[u8],
    record: &RegionalTileRecord,
    bodies: usize,
) -> Result<TileMeshes, String> {
    let key = record.key();
    let closing = &record.closing;
    let glb = QuantizedGlb::open(bytes, "tile.glb", &GlbDecodeLimits::default())
        .map_err(|e| e.to_string())?;
    let node = &glb.document()["nodes"][0];
    let at = node["mesh"].as_u64().ok_or_else(|| bad("no mesh node"))? as usize;
    let scale = vector(&node["scale"], 1.0).as_vec3();
    let mut meshes = TileMeshes {
        origin: vector(&node["translation"], 0.0),
        scale,
        terrain: None,
        closing: Vec::new(),
        water: None,
        plants: Vec::new(),
    };
    let primitives = glb.document()["meshes"][at]["primitives"].as_array();
    for primitive in primitives.ok_or_else(|| bad("no primitives"))? {
        let material = primitive["material"].as_u64().unwrap_or(u64::MAX) as usize;
        let material = &glb.document()["materials"][material];
        let broken = || bad("a primitive is incomplete");
        let mesh = |ground| mesh(&glb, primitive, scale, ground, bodies).ok_or_else(broken);
        let extras = &material["extras"];
        match (
            extras["ashfoxArray"].as_str(),
            extras["ashfoxWater"].is_object(),
        ) {
            (Some("terrain"), false) => {
                let mut mesh = mesh(Some(key.level))?;
                let sides = closing_runs(key, &mesh, closing)?;
                if record.sections.contains_key("bricks") {
                    let end = closing.east.first as usize;
                    let start = end
                        .checked_sub(record.deck_indices as usize)
                        .ok_or_else(broken)?;
                    let indices = mesh.indices_mut().ok_or_else(broken)?;
                    if end > indices.len() {
                        return Err(broken());
                    }
                    if start == end {
                        continue;
                    }
                    match indices {
                        Indices::U16(v) => *v = v[start..end].to_vec(),
                        Indices::U32(v) => *v = v[start..end].to_vec(),
                    }
                } else {
                    meshes.closing = sides;
                }
                meshes.terrain = Some(mesh);
            }
            (None, true) if meshes.water.is_none() => meshes.water = Some(mesh(None)?),
            _ => return Err(bad("a material no tile has")),
        }
    }
    if let Some(ground) = &mut meshes.terrain {
        bank_heights(ground, meshes.water.as_ref(), scale);
    }
    Ok(meshes)
}
