//! The closing walls of finest tiles. A side of them stands behind the column of the neighbour, so
//! it is drawn only while that neighbour is not on screen at the same level.

use crate::regional::plugin::AshfoxRegionalState;
use ashfox_bevy_foundation::regional::TileKey;
use bevy::camera::visibility::Visibility;
use bevy::ecs::change_detection::DetectChangesMut;
use bevy::ecs::component::Component;
use bevy::ecs::system::{Query, Res};
use bevy::mesh::{Indices, Mesh, VertexAttributeValues as Values};

/// Marks the walls of a side with the neighbour they close the tile against.
#[derive(Component)]
pub(crate) struct Closing(pub(crate) TileKey);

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
    mut sides: Query<(&Closing, &mut Visibility)>,
) {
    let Some(open) = &state.open else {
        return;
    };
    for (side, mut visibility) in &mut sides {
        let wanted = if open.picture.shown.contains(&side.0) {
            Visibility::Hidden
        } else {
            Visibility::Inherited
        };
        visibility.set_if_neq(wanted);
    }
}
