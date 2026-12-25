//! The closing walls of finest tiles. A side of them stands behind the column of the neighbour, so
//! it is drawn only while that neighbour is not on screen at the same level.

use crate::regional::plugin::AshfoxRegionalState;
use ashfox_bevy_foundation::regional::TileKey;
use bevy::asset::Assets;
use bevy::camera::visibility::Visibility;
use bevy::ecs::change_detection::DetectChangesMut;
use bevy::ecs::component::Component;
use bevy::ecs::system::{Query, Res, ResMut};
use bevy::mesh::{Indices, Mesh, Mesh3d, VertexAttributeValues as Values};

/// The four runs share an index buffer. Only a change in the neighbours of
/// this tile needs an upload, and a tile surrounded on every side draws none.
#[derive(Component)]
pub(crate) struct Closing {
    runs: Vec<(TileKey, Vec<u32>)>,
    mask: u8,
}
impl Closing {
    pub fn new(key: TileKey, sides: Vec<([i32; 2], usize)>, mesh: &Mesh) -> Self {
        let Some(Indices::U32(all)) = mesh.indices() else {
            unreachable!()
        };
        let mut start = 0;
        let mask = (1 << sides.len()) - 1;
        let runs = sides
            .into_iter()
            .map(|([dx, dz], len)| {
                let indices = all[start..start + len].to_vec();
                start += len;
                (TileKey::new(key.level, key.x + dx, key.z + dz), indices)
            })
            .collect();
        Self { runs, mask }
    }
}

/// The vertices a run of indices uses, as a mesh of their own.
pub(crate) fn cut(mesh: &Mesh, run: &[u32]) -> Option<Mesh> {
    let mut moved = vec![u32::MAX; mesh.count_vertices()];
    let mut kept = Vec::new();
    let indices = run.iter().map(|&old| {
        let new = &mut moved[old as usize];
        if *new == u32::MAX {
            *new = kept.len() as u32;
            kept.push(old as usize);
        }
        *new
    });
    let indices: Vec<u32> = indices.collect();
    let mut part = Mesh::new(mesh.primitive_topology(), mesh.asset_usage);
    for (&attribute, values) in mesh.attributes() {
        let values = match values {
            Values::Sint16x4(v) => Values::Sint16x4(kept.iter().map(|&i| v[i]).collect()),
            Values::Sint8x4(v) => Values::Sint8x4(kept.iter().map(|&i| v[i]).collect()),
            Values::Uint16x2(v) => Values::Uint16x2(kept.iter().map(|&i| v[i]).collect()),
            Values::Uint8x2(v) => Values::Uint8x2(kept.iter().map(|&i| v[i]).collect()),
            _ => return None,
        };
        part.insert_attribute(attribute, values);
    }
    part.insert_indices(Indices::U32(indices));
    Some(part)
}

pub(crate) fn close_sides(
    state: Res<AshfoxRegionalState>,
    mut meshes: ResMut<Assets<Mesh>>,
    mut sides: Query<(&Mesh3d, &mut Closing, &mut Visibility)>,
) {
    let Some(open) = &state.open else { return };
    for (mesh, mut walls, mut visibility) in &mut sides {
        let mut mask = 0;
        for (i, (key, _)) in walls.runs.iter().enumerate() {
            if !open.picture.shown.contains(key) {
                mask |= 1 << i;
            }
        }
        if walls.mask == mask {
            continue;
        }
        if mask == 0 {
            visibility.set_if_neq(Visibility::Hidden);
        } else if let Some(mut mesh) = meshes.get_mut(&mesh.0) {
            let indices = walls
                .runs
                .iter()
                .enumerate()
                .filter(|(i, _)| mask & (1 << i) != 0)
                .flat_map(|(_, (_, indices))| indices.iter().copied())
                .collect();
            mesh.insert_indices(Indices::U32(indices));
            visibility.set_if_neq(Visibility::Inherited);
        }
        walls.mask = mask;
    }
}
