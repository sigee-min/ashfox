//! Logical streaming is driven by gameplay residency, independently of render LOD.
use super::{plugin::AshfoxRegionalState, source::RegionalSections, tile::read_list};
use ashfox_bevy_foundation::regional::{
    RegionalFileRef, RegionalPlacement,
    spatial::{SpatialLeaf, SpatialTicket, read_spatial, spatial_leaf, spatial_neighbours},
};
use bevy::tasks::{IoTaskPool, Task};
use std::collections::{BTreeMap, BTreeSet};

impl AshfoxRegionalState {
    /// Read one collision leaf using the open world's verified source.
    /// Start with `SpatialWorld::request`, retain the ticket for cancellation, and queue
    /// `SpatialWorld::publish` on success. Drop the task and cancel the ticket on unload.
    /// Only tickets for the currently published revision can load.
    pub fn read_spatial_leaf(
        &self,
        ticket: &SpatialTicket,
    ) -> Option<Task<Result<SpatialLeaf, String>>> {
        let open = self.open.as_ref()?;
        let edits = self.edits();
        let revision = ticket.revision();
        let h = &open.index.header;
        let tile = ticket.tile();
        if revision.generation != open.serial
            || revision.world != open.world
            || edits.map_or(revision.revision != 0, |e| e.revision() != revision)
            || revision.base_digest != open.source.generation
            || ticket.side() != h.block_meters * f64::from(h.tile_blocks)
            || tile.level != 0
        {
            return None;
        }
        let source = open.source.clone();
        let index = open.index.clone();
        let ticket = ticket.clone();
        let mut owners = Vec::new();
        for key in spatial_neighbours(tile, &index.header) {
            let id = key.chunk_key(&revision.world);
            let names: &[&str] = if key == tile {
                &["placements", "spatial"]
            } else {
                &["placements"]
            };
            let changed = if let Some(pack) = edits.and_then(|e| e.payload(&id)) {
                let record = edits?.tile(&id)?;
                Some((
                    record.placements,
                    RegionalSections::committed(record, pack, names),
                ))
            } else {
                None
            };
            owners.push((key, id, names, changed));
        }
        Some(IoTaskPool::get().spawn(async move {
            let header = &index.header;
            let mut placements = BTreeMap::new();
            let mut needed = BTreeSet::new();
            let mut terrain = None;
            for (key, id, names, changed) in owners {
                let (expected, sections) = if let Some(pair) = changed {
                    pair
                } else {
                    let record = index.tiles.get(&key).ok_or("missing placement owner")?;
                    (record.placements, source.sections(record, names).await?)
                };
                if key == tile {
                    terrain = Some(
                        read_spatial(sections.get("spatial").ok_or("missing spatial range")?)
                            .map_err(|e| e.to_string())?,
                    );
                }
                let list = read_list::<RegionalPlacement>(sections.get("placements"))?;
                if list.len() != expected as usize || list.iter().any(|p| p.turn >= 4) {
                    return Err("invalid spatial placements".into());
                }
                for p in &list {
                    needed.insert(p.archetype);
                    let a = header
                        .archetypes
                        .get(p.archetype)
                        .ok_or("unknown placement")?;
                    if let Some(inside) = &a.interior {
                        needed.extend(inside.props.iter().map(|p| p.archetype));
                    }
                }
                placements.insert(id, list);
            }
            let mut bodies = BTreeMap::new();
            for at in needed {
                let file = header
                    .archetypes
                    .get(at)
                    .and_then(|a| a.files.iter().find(|f| f.role == "spatial.json"))
                    .ok_or("missing spatial archetype")?;
                let bytes = source
                    .file(&RegionalFileRef {
                        path: file.path.clone(),
                        bytes: file.bytes,
                        sha256: file.sha256.clone(),
                    })
                    .await?;
                bodies.insert(at, read_spatial(&bytes).map_err(|e| e.to_string())?);
            }
            let terrain = terrain.ok_or("missing terrain")?;
            let items = spatial_leaf(
                ticket.revision(),
                tile,
                header,
                &terrain,
                |k| placements.get(k).map(Vec::as_slice),
                |i| bodies.get(&i),
            )
            .ok_or("incomplete spatial leaf")?;
            Ok(ticket.prepare(&items))
        }))
    }
}
