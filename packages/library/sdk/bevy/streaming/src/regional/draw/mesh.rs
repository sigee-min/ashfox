//! The mesh section of a tile as Bevy meshes. The pack already holds every attribute: this moves
//! ground codes into integer vertex inputs. Water uses native mesh attributes.

use ashfox_bevy_foundation::regional::{RegionalDecoration, RegionalTileRecord, TileKey};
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

pub(super) fn bounds(mesh: &Mesh, scale: Vec3) -> Aabb {
    let Some(Values::Sint16x4(grid)) = mesh.attribute(GRID) else {
        unreachable!()
    };
    let points = grid.iter().map(|&[x, y, z, _]| {
        let p = Vec3::new(f32::from(x), f32::from(y), f32::from(z));
        (p / 32767.0).max(Vec3::NEG_ONE) * scale
    });
    Aabb::enclosing(points).unwrap_or_default()
}

/// Where the plants of each finest child stand while a level-one tile shows their ground, by
/// `z * 2 + x`. A child with nothing to move has no table.
pub(crate) type Feet = [Option<std::sync::Arc<[u32]>>; 4];

/// The shared voxel core settles the tables. `heights` are the fine tops of the children.
pub(super) fn shown_feet(
    picture: &TileMeshes,
    side: usize,
    meters: f64,
    heights: &[Option<Vec<i16>>; 4],
) -> Result<Feet, ashfox_voxel_core::Error> {
    let mut feet = Feet::default();
    // A parent of level one: one position step across is a column, and one up is a tick.
    let half = side as i32;
    let mut ground = Vec::new();
    for (_, mesh) in &picture.terrain {
        let (Some(Values::Sint16x4(grid)), Some(indices)) = (mesh.attribute(GRID), mesh.indices())
        else {
            unreachable!()
        };
        ground.extend(indices.iter().map(|i| {
            let [x, y, z, _] = grid[i].map(i32::from);
            [x + half, y, z + half]
        }));
    }
    let mut water = Vec::new();
    if let Some(mesh) = &picture.water {
        let (Some(Values::Float32x3(points)), Some(indices)) =
            (mesh.attribute(Mesh::ATTRIBUTE_POSITION), mesh.indices())
        else {
            unreachable!()
        };
        let column = |v: f32| (f64::from(v) / meters).round() as i32;
        water.extend(indices.iter().map(|i| {
            let [x, y, z] = points[i];
            [column(x) + half, column(2. * y), column(z) + half]
        }));
    }
    let (ground, water) = (ground.as_chunks::<3>().0, water.as_chunks::<3>().0);
    for (i, fine) in heights.iter().enumerate() {
        let Some(fine) = fine else {
            continue;
        };
        let at = [i % 2, i / 2].map(|n| (n * side) as i32);
        let table = ashfox_voxel_core::shown_feet(
            side,
            at,
            fine,
            ground.iter().copied(),
            water.iter().copied(),
        )?;
        feet[i] = (!table.is_empty()).then(|| table.into());
    }
    Ok(feet)
}

/// The meshes of one tile.
pub(crate) struct TileMeshes {
    /// Where the vertices are measured from, in metres.
    pub(crate) origin: DVec3,
    pub(super) scale: Vec3,
    /// A body or deck, then each independently hidden boundary.
    pub(super) terrain: Vec<(Option<TileKey>, Mesh)>,
    pub(crate) water: Option<Mesh>,
    /// Small plants of a finest tile, each kind with its cells.
    pub(crate) plants: Vec<RegionalDecoration>,
}

impl TileMeshes {
    pub(super) fn bytes(&self) -> u64 {
        let parts = self.terrain.iter().map(|(_, m)| m).chain(&self.water);
        parts
            .map(|m| {
                let indices = m.get_index_buffer_bytes().map_or(0, <[u8]>::len);
                (m.get_vertex_buffer_size()
                    + indices.next_multiple_of(4)
                    + size_of::<super::spawn::Part>()
                    + size_of::<bevy::mesh::Mesh3d>()
                    + size_of::<Aabb>()
                    + size_of::<bevy::render::mesh::MeshMetadata>()
                    + size_of::<bevy::render::mesh::RenderMesh>()) as u64
            })
            .sum()
    }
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
        lamps.push(super::super::light::bind_light_st(l, [s[0], s[1]])?);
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
    let glb = QuantizedGlb::open(bytes, "tile.glb", &GlbDecodeLimits::default())
        .map_err(|e| e.to_string())?;
    let node = &glb.document()["nodes"][0];
    let at = node["mesh"].as_u64().ok_or_else(|| bad("no mesh node"))? as usize;
    let scale = vector(&node["scale"], 1.0).as_vec3();
    let mut meshes = TileMeshes {
        origin: vector(&node["translation"], 0.0),
        scale,
        terrain: Vec::new(),
        water: None,
        plants: Vec::new(),
    };
    let mut terrain = None;
    let primitives = glb.document()["meshes"][at]["primitives"].as_array();
    for primitive in primitives.ok_or_else(|| bad("no primitives"))? {
        let material = primitive["material"].as_u64().unwrap_or(u64::MAX) as usize;
        let material = &glb.document()["materials"][material];
        let broken = || bad("a primitive is incomplete");
        let mesh = |ground| mesh(&glb, primitive, scale, ground, bodies).ok_or_else(broken);
        let alpha = match material["alphaMode"].as_str() {
            Some("BLEND") => bevy::material::AlphaMode::Blend,
            None | Some("OPAQUE") => bevy::material::AlphaMode::Opaque,
            _ => return Err(broken()),
        };
        let extras: ashfox_bevy_look::render::MaterialExtras =
            serde_json::from_value(material["extras"].clone()).map_err(|_| broken())?;
        match extras.checked(alpha).and_then(|e| e.tile_ground()) {
            Some(true) if terrain.is_none() => terrain = Some(mesh(Some(record.level))?),
            Some(false) if meshes.water.is_none() => meshes.water = Some(mesh(None)?),
            _ => return Err(bad("a material no tile has")),
        }
    }
    if let Some(mut ground) = terrain {
        bank_heights(&mut ground, meshes.water.as_ref(), scale);
        let indices = ground.indices().unwrap();
        let mut end = indices.len();
        for (range, [dx, dz]) in record.closing.sides().into_iter().rev() {
            if range.count == 0 {
                continue;
            }
            let start = range.first as usize;
            if start + range.count as usize != end || !range.count.is_multiple_of(3) {
                return Err(bad("closing walls do not end the ground"));
            }
            if record.voxels.is_none() {
                let x = record
                    .x
                    .checked_add(dx)
                    .ok_or_else(|| bad("invalid wall x"))?;
                let z = record
                    .z
                    .checked_add(dz)
                    .ok_or_else(|| bad("invalid wall z"))?;
                let key = TileKey::new(record.level, x, z);
                let wall = part(&ground, indices.iter().skip(start).take(end - start))?;
                meshes.terrain.push((Some(key), wall));
            }
            end = start;
        }
        let start = if record.voxels.is_some() {
            end.checked_sub(record.deck_indices as usize)
                .ok_or_else(|| bad("invalid deck"))?
        } else {
            0
        };
        if !(end - start).is_multiple_of(3) {
            return Err(bad("invalid deck"));
        }
        if start < end {
            let body = part(&ground, indices.iter().skip(start).take(end - start))?;
            meshes.terrain.push((None, body));
        }
        meshes.terrain.reverse();
    }
    Ok(meshes)
}

// Weld only identical shader inputs, after bank heights are known. Keep triangle order
// and give each independently visible run its own compact index space.
fn part(source: &Mesh, indices: impl Iterator<Item = usize>) -> Result<Mesh, String> {
    let (
        Some(Values::Sint16x4(grid)),
        Some(Values::Uint16x2(surface)),
        Some(Values::Uint8x4(light)),
    ) = (
        source.attribute(GRID),
        source.attribute(SURFACE),
        source.attribute(LIGHT),
    )
    else {
        unreachable!()
    };
    let mut unique = bevy::platform::collections::HashMap::new();
    let mut points = Vec::new();
    let mut params = Vec::new();
    let mut lamps = Vec::new();
    let mut local = Vec::with_capacity(indices.size_hint().0);
    for i in indices {
        let vertex = (
            *grid.get(i).ok_or_else(|| bad("invalid ground index"))?,
            surface[i],
            light[i],
        );
        let at = unique.entry(vertex).or_insert_with(|| {
            points.push(vertex.0);
            params.push(vertex.1);
            lamps.push(vertex.2);
            (points.len() - 1) as u32
        });
        local.push(*at);
    }
    let indices = if points.len() <= 1 << 16 {
        Indices::U16(local.into_iter().map(|i| i as u16).collect())
    } else {
        Indices::U32(local)
    };
    Ok(Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD,
    )
    .with_inserted_attribute(GRID, Values::Sint16x4(points))
    .with_inserted_attribute(SURFACE, Values::Uint16x2(params))
    .with_inserted_attribute(LIGHT, Values::Uint8x4(lamps))
    .with_inserted_indices(indices))
}
