//! The mesh section of a tile as Bevy meshes. The pack already holds every attribute: this moves
//! each one into the slot the materials read and computes nothing but the value behind a light byte.

use super::closing::cut;
use ashfox_bevy_foundation::regional::{RegionalClosing, RegionalDecoration};
use ashfox_bevy_foundation::{GlbDecodeLimits, normalize_glb};
use bevy::asset::RenderAssetUsages;
use bevy::math::{DVec3, Vec3};
use bevy::mesh::{Indices, Mesh, PrimitiveTopology};
use serde_json::Value;

const TERRAIN: &str = "world_voxel_terrain_pbr";
const WATER: &str = "world_water";
/// Bounce tint of one step of a tint index.
const TINT_STEP: f32 = 0.175;
/// Half steps of a block light level.
const LIGHT_STEPS: f32 = 30.0;

/// The closing walls of each side that has some, with the step along X and Z to its neighbour.
pub(crate) type Walls = Vec<([i32; 2], Mesh)>;

/// The meshes of one tile.
pub(crate) struct TileMeshes {
    /// Where the vertices are measured from, in metres.
    pub(crate) origin: DVec3,
    /// The ground that is always drawn.
    pub(crate) terrain: Option<Mesh>,
    pub(crate) closing: Walls,
    pub(crate) water: Option<Mesh>,
    /// Small plants of a finest tile, each kind with its cells.
    pub(crate) plants: Vec<RegionalDecoration>,
}

struct Glb {
    doc: Value,
    bin: Vec<u8>,
}

fn bad(what: &str) -> String {
    format!("tile mesh: {what}")
}

/// One component of an accessor, by its glTF component type.
fn component(kind: u64, normalized: bool, b: &[u8]) -> Option<f32> {
    let value = match kind {
        5120 => f32::from(i8::from_le_bytes([b[0]])),
        5121 => f32::from(b[0]),
        5122 => f32::from(i16::from_le_bytes([b[0], b[1]])),
        5123 => f32::from(u16::from_le_bytes([b[0], b[1]])),
        5125 => u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f32,
        5126 => f32::from_le_bytes([b[0], b[1], b[2], b[3]]),
        _ => return None,
    };
    let scale = match kind {
        5120 => 127.0,
        5121 => 255.0,
        5122 => 32767.0,
        5123 => 65535.0,
        _ => 1.0,
    };
    Some(if normalized {
        (value / scale).max(-1.0)
    } else {
        value
    })
}

impl Glb {
    fn open(bytes: &[u8]) -> Result<Self, String> {
        let limits = GlbDecodeLimits::default();
        let glb = normalize_glb(bytes, "tile.glb", &limits).map_err(|e| e.to_string())?;
        let glb = glb.bytes;
        let length = |at: usize| {
            let word = glb.get(at..at + 4)?;
            Some(u32::from_le_bytes(word.try_into().ok()?) as usize)
        };
        let json = length(12).and_then(|n| glb.get(20..20 + n));
        let json = json.ok_or_else(|| bad("no JSON chunk"))?;
        let bin = glb.get(28 + json.len()..).unwrap_or_default().to_vec();
        let doc = serde_json::from_slice(json).map_err(|e| e.to_string())?;
        Ok(Self { doc, bin })
    }

    /// The elements of an accessor, the components beyond its type left zero.
    fn read(&self, accessor: &Value) -> Option<Vec<[f32; 4]>> {
        let accessor = self.doc["accessors"].get(accessor.as_u64()? as usize)?;
        let view = accessor["bufferView"].as_u64()? as usize;
        let view = self.doc["bufferViews"].get(view)?;
        let kind = accessor["componentType"].as_u64()?;
        let size = match kind {
            5120 | 5121 => 1,
            5122 | 5123 => 2,
            _ => 4,
        };
        let parts = match accessor["type"].as_str()? {
            "SCALAR" => 1,
            "VEC2" => 2,
            "VEC3" => 3,
            "VEC4" => 4,
            _ => return None,
        };
        let number = |value: &Value| value.as_u64().unwrap_or(0) as usize;
        let start = number(&view["byteOffset"]) + number(&accessor["byteOffset"]);
        let stride = view["byteStride"]
            .as_u64()
            .map_or(size * parts, |s| s as usize);
        let normalized = accessor["normalized"].as_bool().unwrap_or(false);
        (0..number(&accessor["count"]))
            .map(|at| {
                let from = start + at * stride;
                let element = self.bin.get(from..from + size * parts)?;
                let mut out = [0.0; 4];
                for (slot, bytes) in out.iter_mut().zip(element.chunks_exact(size)) {
                    *slot = component(kind, normalized, bytes)?;
                }
                Some(out)
            })
            .collect()
    }

    /// Positions, normals and indices of a primitive as a mesh without the material's own inputs.
    fn mesh(&self, primitive: &Value, scale: Vec3) -> Option<(Mesh, usize)> {
        let attributes = &primitive["attributes"];
        let positions: Vec<[f32; 3]> = self
            .read(&attributes["POSITION"])?
            .into_iter()
            .map(|p| (Vec3::new(p[0], p[1], p[2]) * scale).to_array())
            .collect();
        let normals: Vec<[f32; 3]> = self
            .read(&attributes["NORMAL"])?
            .into_iter()
            .map(|n| [n[0], n[1], n[2]])
            .collect();
        let count = positions.len();
        let indices = self.read(&primitive["indices"])?;
        let indices: Vec<u32> = indices.into_iter().map(|i| i[0] as u32).collect();
        if normals.len() != count || indices.iter().any(|&i| i as usize >= count) {
            return None;
        }
        let mut mesh = Mesh::new(
            PrimitiveTopology::TriangleList,
            RenderAssetUsages::RENDER_WORLD,
        );
        mesh.insert_attribute(Mesh::ATTRIBUTE_POSITION, positions);
        mesh.insert_attribute(Mesh::ATTRIBUTE_NORMAL, normals);
        mesh.insert_indices(Indices::U32(indices));
        Some((mesh, count))
    }

    /// UV 0 is sky access and exposure, UV 1 occlusion and texture layer, the colour the bounce
    /// tint and, in alpha, the baked lamp light. Parents carry no light of their own.
    fn light(&self, mesh: &mut Mesh, primitive: &Value, count: usize, lamps: bool) -> Option<()> {
        let attributes = &primitive["attributes"];
        let optional = |name: &str, absent: [f32; 4]| match attributes.get(name) {
            Some(accessor) => self.read(accessor).filter(|v| v.len() == count),
            None => Some(vec![absent; count]),
        };
        let sky = optional("_SKY_EDGE", [1.0, 1.0, 0.0, 0.0])?;
        let surface = optional("TEXCOORD_1", [1.0, 0.0, 0.0, 0.0])?;
        let light = optional("_LIGHT_ST", [0.0; 4])?;
        let colors: Vec<[f32; 4]> = light
            .into_iter()
            .map(|l| {
                let tint = l[0] as u32;
                let step = |at: u32| 1.0 + ((tint >> at) & 3) as f32 * TINT_STEP;
                let block = if lamps { l[1] / LIGHT_STEPS } else { 0.0 };
                [step(0), step(2), step(4), block.min(1.0)]
            })
            .collect();
        let pair = |v: Vec<[f32; 4]>| v.into_iter().map(|v| [v[0], v[1]]).collect::<Vec<_>>();
        mesh.insert_attribute(Mesh::ATTRIBUTE_UV_0, pair(sky));
        mesh.insert_attribute(Mesh::ATTRIBUTE_UV_1, pair(surface));
        mesh.insert_attribute(Mesh::ATTRIBUTE_COLOR, colors);
        Some(())
    }
}

fn vector(value: &Value, absent: f64) -> DVec3 {
    let axis = |at: usize| value[at].as_f64().unwrap_or(absent);
    DVec3::new(axis(0), axis(1), axis(2))
}

/// The ground without its closing walls, and those of each side that has some.
fn split(mesh: Mesh, closing: &RegionalClosing) -> Result<(Mesh, Walls), String> {
    let all: Vec<u32> = match mesh.indices() {
        Some(Indices::U32(all)) => all.clone(),
        _ => return Err(bad("the ground has no indices")),
    };
    let walls: u64 = closing.sides().iter().map(|s| u64::from(s.0.count)).sum();
    let body = (all.len() as u64).checked_sub(walls);
    let mut at = body.ok_or_else(|| bad("closing walls outgrow the ground"))? as usize;
    if walls == 0 {
        return Ok((mesh, Vec::new()));
    }
    let part = |run: &[u32]| cut(&mesh, run).ok_or_else(|| bad("the ground cannot be split"));
    let ground = part(&all[..at])?;
    let mut sides = Vec::new();
    for (range, step) in closing.sides() {
        if range.count > 0 {
            if range.first as usize != at {
                return Err(bad("closing walls do not end the ground"));
            }
            sides.push((step, part(&all[at..at + range.count as usize])?));
            at += range.count as usize;
        }
    }
    Ok((ground, sides))
}

/// Reads the mesh section. `lamps` keeps the baked lamp light, for tiles no point light reaches.
pub(crate) fn read_meshes(
    bytes: &[u8],
    lamps: bool,
    closing: &RegionalClosing,
) -> Result<TileMeshes, String> {
    let glb = Glb::open(bytes)?;
    let node = &glb.doc["nodes"][0];
    let at = node["mesh"].as_u64().ok_or_else(|| bad("no mesh node"))? as usize;
    let scale = vector(&node["scale"], 1.0).as_vec3();
    let mut meshes = TileMeshes {
        origin: vector(&node["translation"], 0.0),
        terrain: None,
        closing: Vec::new(),
        water: None,
        plants: Vec::new(),
    };
    let primitives = glb.doc["meshes"][at]["primitives"].as_array();
    for primitive in primitives.ok_or_else(|| bad("no primitives"))? {
        let material = primitive["material"].as_u64().unwrap_or(u64::MAX) as usize;
        let material = &glb.doc["materials"][material];
        let broken = || bad("a primitive is incomplete");
        let (mut mesh, count) = glb.mesh(primitive, scale).ok_or_else(broken)?;
        match material["name"].as_str() {
            Some(TERRAIN) => {
                glb.light(&mut mesh, primitive, count, lamps)
                    .ok_or_else(broken)?;
                let (ground, sides) = split(mesh, closing)?;
                meshes.terrain = Some(ground);
                meshes.closing = sides;
            }
            Some(WATER) => meshes.water = Some(mesh),
            _ => return Err(bad("a material no tile has")),
        }
    }
    Ok(meshes)
}
