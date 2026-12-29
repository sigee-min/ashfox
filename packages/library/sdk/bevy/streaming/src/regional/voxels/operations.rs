//! Atomic regional edits in absolute block coordinates.
use super::{
    Layout,
    core::{self, Bounds, Cell, Command, Edit, Error, Lighting, Revision},
};
use crate::{
    delta::{DeltaCell, DeltaDocument, DeltaError},
    regional::AshfoxRegionalState,
};
use ashfox_bevy_foundation::{assets::game::StatePart, regional::RegionalRevision};
use bevy::prelude::{Event, Mut, World};

/// Emitted once after all consumers see the committed revision.
#[derive(Event, Debug)]
pub struct VoxelRevision(
    pub RegionalRevision,
    /// One-shot cues in batch and declaration order, with absolute cell coordinates.
    pub Vec<([i32; 3], ashfox_bevy_foundation::assets::game::StateCue)>,
);

/// A refused operation leaves the committed revision intact.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VoxelError {
    /// A world, cell, occupancy or resource precondition failed.
    Core(Error),
    /// The save is invalid or contains application state.
    Save(DeltaError),
}
impl From<Error> for VoxelError {
    fn from(e: Error) -> Self {
        Self::Core(e)
    }
}
impl From<DeltaError> for VoxelError {
    fn from(e: DeltaError) -> Self {
        Self::Save(e)
    }
}
type Result<T> = std::result::Result<T, VoxelError>;

/// Regional operations on the Bevy world. Occupant bounds are absolute metres.
pub trait RegionalVoxels {
    /// Apply an atomic batch against the current generation.
    fn apply_edits(
        &mut self,
        expected: &RegionalRevision,
        changes: &[DeltaCell],
        occupants: &[Bounds],
    ) -> Result<RegionalRevision>;
    /// Serialize the current AFXD v2 voxel cut for application-owned storage.
    fn save(&self) -> Result<Vec<u8>>;
    /// Replace the complete patch, including undo of absent cells.
    fn restore(
        &mut self,
        expected: &RegionalRevision,
        bytes: &[u8],
        occupants: &[Bounds],
    ) -> Result<RegionalRevision>;
}

impl Layout<'_> {
    fn local(&self, [x, y, z]: [i32; 3]) -> Result<Cell> {
        let mut owner = None;
        let mut tiles = &self.tiles[..];
        while let Some(t) = tiles.first() {
            let p = t.placement;
            tiles = &tiles[tiles.partition_point(|t| t.placement.id == p.id)..];
            let Lighting::Structure { size, .. } = t.lighting else {
                continue;
            };
            let [tx, ty, tz] = p.translation;
            let (mut u, mut w) = (i64::from(x) - i64::from(tx), i64::from(z) - i64::from(tz));
            for _ in 0..p.yaw() {
                (u, w) = (w, !u)
            }
            let local = [u, i64::from(y) - i64::from(ty.div_euclid(2)), w];
            if local
                .iter()
                .zip(size)
                .all(|(&a, b)| (0..i64::from(b)).contains(&a))
                && owner.replace(Cell(p.id, local.map(|v| v as i32))).is_some()
            {
                return Err(Error::Invalid.into());
            }
        }
        if let Some(cell) = owner {
            return Ok(cell);
        }
        if self.tiles.first().is_none_or(|t| t.placement.id != 0) {
            return Err(Error::Unavailable.into());
        }
        Ok(Cell(0, [x, y, z]))
    }
    pub(crate) fn absolute(&self, cell: Cell) -> Result<[i32; 3]> {
        if cell.0 == 0 {
            return Ok(cell.1);
        }
        let i = self.tiles.partition_point(|t| t.placement.id < cell.0);
        let p = self
            .tiles
            .get(i)
            .filter(|t| t.placement.id == cell.0)
            .ok_or(Error::Unavailable)?
            .placement;
        let [x, y, z] = p.world_cell(cell.1)?;
        Ok([x, y.div_euclid(2), z])
    }
}

impl AshfoxRegionalState {
    /// Identity of the current regional generation and edit ordinal.
    pub fn revision(&self) -> Option<&RegionalRevision> {
        Some(&self.open.as_ref()?.base)
    }
    /// Read one immutable revision of the cells, collision and navigation in block units.
    pub fn voxels<T>(&self, read: impl FnOnce(&core::World) -> T) -> Option<T> {
        Some(read(self.pin_voxels()?.world()))
    }
    /// Cast a displacement in absolute metres and return the cell for an ordinary edit.
    pub fn pick_block(
        &self,
        origin: [f64; 3],
        displacement: [f64; 3],
    ) -> Result<Option<DeltaCell>> {
        let open = self.open.as_ref().ok_or(Error::Unavailable)?;
        let resident = open.voxels.as_ref().ok_or(Error::Unavailable)?.live.load();
        let world = resident.snapshot();
        let scale = |v: f64| v / open.index.header.block_meters;
        let Some(hit) = world.cast(
            origin.map(scale),
            None,
            displacement.map(scale),
            u32::MAX,
            |id| !world.detached.contains(&id),
        )?
        else {
            return Ok(None);
        };
        Ok(Some(DeltaCell {
            cell: resident.borrow_layout().absolute(hit.cell)?,
            value: world.value(hit.material)?,
        }))
    }
    /// Resolve a joint at an absolute block cell to its placement, local cell and committed state.
    pub fn block_part(&self, at: [i32; 3], joint: &str) -> Option<(Cell, u8, StatePart)> {
        let resident = self.open.as_ref()?.voxels.as_ref()?.live.load();
        let cell = resident.borrow_layout().local(at).ok()?;
        let world = resident.snapshot();
        let value = world.value(world.cell(cell).ok()?).ok()?;
        let block = resident
            .borrow_linked()
            .data
            .blocks
            .iter()
            .find(|b| world.block_id(&b.name) == Some(value.block_id))?;
        let part = block
            .states
            .as_ref()?
            .parts
            .iter()
            .find(|p| p.joint == joint)?;
        Some((cell, value.state, part.clone()))
    }
    /// Resolve an absolute cell for light and route queries.
    pub fn voxel_cell(&self, at: [i32; 3]) -> Result<Cell> {
        let resident = self
            .open
            .as_ref()
            .and_then(|o| o.voxels.as_ref())
            .ok_or(Error::Unavailable)?
            .live
            .load();
        let l = resident.borrow_layout();
        let cell = l.local(at)?;
        resident.snapshot().base(cell)?;
        Ok(cell)
    }
}

enum Change<'a> {
    Batch(&'a [DeltaCell]),
    Restore(DeltaDocument),
}

#[derive(Default)]
pub(crate) struct Scratch {
    edits: Vec<Edit>,
    bounds: Vec<Bounds>,
}

impl RegionalVoxels for World {
    fn apply_edits(
        &mut self,
        expected: &RegionalRevision,
        changes: &[DeltaCell],
        occupants: &[Bounds],
    ) -> Result<RegionalRevision> {
        publish(self, expected, Change::Batch(changes), occupants)
    }
    fn restore(
        &mut self,
        expected: &RegionalRevision,
        bytes: &[u8],
        occupants: &[Bounds],
    ) -> Result<RegionalRevision> {
        publish(
            self,
            expected,
            Change::Restore(DeltaDocument::read_cut(bytes)?),
            occupants,
        )
    }
    fn save(&self) -> Result<Vec<u8>> {
        let open = self
            .get_resource::<AshfoxRegionalState>()
            .and_then(|s| s.open.as_ref())
            .ok_or(Error::Unavailable)?;
        let resident = open.voxels.as_ref().ok_or(Error::Unavailable)?.live.load();
        let layout = resident.borrow_layout();
        let live = resident.snapshot();
        let cells = live
            .delta()
            .map(|e| {
                Ok(DeltaCell {
                    cell: layout.absolute(e.cell)?,
                    value: e.value,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(DeltaDocument {
            world: open.base.world.clone(),
            base_digest: open.base.base_digest.clone(),
            revision: live.cut(),
            cells,
            tick: 0,
            period: 1.,
            removed: vec![],
            entities: vec![],
            interactions: vec![],
            sequences: vec![],
            windows: vec![],
        }
        .serialize()?)
    }
}

// A missing wet neighbour cannot certify a dry edit. Keep the complete
// revision until the owner and its matching geometry can be published.
fn check_medium(
    ecs: &mut World,
    index: &ashfox_bevy_foundation::regional::RegionalIndex,
    changes: &[DeltaCell],
) -> Result<()> {
    use ashfox_bevy_foundation::regional::{
        TileKey,
        spatial::{Layer, Path, Probe, SpatialAllowance, SpatialQuery, SpatialWorld},
    };
    let side = index.header.tile_blocks as i32;
    let m = index.header.block_meters;
    let mut scratch = None;
    for delta in changes.iter().filter(|d| d.value.block_id == 0) {
        let [x, y, z] = delta.cell;
        let wet = [x.saturating_sub(1), x.saturating_add(1)].iter().any(|a| {
            [z.saturating_sub(1), z.saturating_add(1)].iter().any(|b| {
                let key = TileKey::new(0, a.div_euclid(side), b.div_euclid(side));
                index
                    .tiles
                    .get(&key)
                    .and_then(|tile| tile.water.last())
                    .is_some_and(|level| *level >= y.saturating_mul(2))
            })
        });
        if !wet {
            continue;
        }
        let query = SpatialQuery {
            origin: delta.cell.map(|n| (f64::from(n) + 0.5) * m),
            probe: Probe::Box { half: [m / 2.; 3] },
            path: Path::Overlap,
            layers: Some(vec![Layer::Water]),
            limit: 1,
            exclude: None,
        };
        let dry = ecs.try_resource_scope(|world, mut allowance: Mut<SpatialAllowance>| {
            let spatial = world.get_resource::<SpatialWorld>()?;
            let scratch = scratch.get_or_insert_with(|| spatial.scratch());
            let status = spatial.query(&query, scratch, &mut allowance).status;
            Some(
                status == "miss"
                    || status == "hit"
                        && spatial
                            .query(
                                &SpatialQuery {
                                    probe: Probe::Point,
                                    ..query
                                },
                                scratch,
                                &mut allowance,
                            )
                            .status
                            == "hit",
            )
        });
        if dry != Some(Some(true)) {
            return Err(Error::Unavailable.into());
        }
    }
    Ok(())
}

fn publish(
    ecs: &mut World,
    expected: &RegionalRevision,
    change: Change,
    occupants: &[Bounds],
) -> Result<RegionalRevision> {
    let mut cues = Vec::new();
    #[cfg(feature = "render")]
    let mut transitions = Vec::new();
    let next = ecs
        .try_resource_scope(|_ecs, mut state: Mut<AshfoxRegionalState>| -> Result<_> {
            let open = state.open.as_mut().ok_or(Error::Unavailable)?;
            if &open.base != expected {
                return Err(Error::Stale.into());
            }
            check_medium(
                _ecs,
                &open.index,
                match &change {
                    Change::Batch(rows) => rows,
                    Change::Restore(doc) => &doc.cells,
                },
            )?;
            let resident = open.voxels.as_ref().ok_or(Error::Unavailable)?.live.load();
            let scale = open.index.header.block_meters;
            let scratch = &mut open.scratch;
            scratch.bounds.clear();
            scratch.bounds.extend(occupants.iter().map(|b| Bounds {
                min: b.min.map(|v| v / scale),
                max: b.max.map(|v| v / scale),
            }));
            let cmd = Command {
                expected: Revision {
                    world: &expected.world,
                    digest: &expected.base_digest,
                    generation: expected.generation,
                    revision: expected.revision,
                },
                sequence: expected.revision.checked_add(1).ok_or(Error::Capacity)?,
            };
            let diff = resident.with(|r| -> Result<core::WorldDiff> {
                let layout = r.layout;
                let live = r.state.root.load();
                let commit = match change {
                    Change::Batch(batch) => {
                        if batch.len() > super::BUDGET.edits {
                            return Err(Error::Capacity.into());
                        }
                        scratch.edits.clear();
                        let mut references = Vec::new();
                        for e in batch {
                            let cell = layout.local(e.cell)?;
                            let before = live.cell(cell)?;
                            let after = live.resolve(e.value, live.base(cell)?)?;
                            let old = live.value(before)?;
                            #[cfg(feature = "render")]
                            let mut motion = None;
                            if old.block_id == e.value.block_id
                                && old.state != e.value.state
                                && let Some(block) = r
                                    .linked
                                    .data
                                    .blocks
                                    .iter()
                                    .find(|b| live.block_id(&b.name) == Some(old.block_id))
                                && let Some(edge) = block.states.as_ref().and_then(|s| {
                                    s.transitions
                                        .iter()
                                        .find(|t| t.from == old.state && t.to == e.value.state)
                                })
                            {
                                #[cfg(feature = "render")]
                                if edge.duration > 0.
                                    && block.states.as_ref().is_some_and(|s| !s.parts.is_empty())
                                {
                                    motion = Some((
                                        block.clone(),
                                        old.state,
                                        e.value.state,
                                        edge.duration,
                                    ));
                                }
                                for cue in &edge.cues {
                                    references.push(core::CueRef {
                                        cell,
                                        index: cues.len(),
                                    });
                                    cues.push((e.cell, cue.clone()));
                                }
                            }
                            #[cfg(feature = "render")]
                            if before != after {
                                transitions.push((e.cell, motion));
                            }
                            scratch.edits.push(Edit {
                                cell,
                                before,
                                after,
                            });
                        }
                        live.commit(
                            cmd,
                            &scratch.edits,
                            &references,
                            &scratch.bounds,
                            &mut || false,
                        )?
                    }
                    Change::Restore(doc) => {
                        let mut cells = doc
                            .cells
                            .iter()
                            .map(|e| {
                                Ok(core::DeltaCell {
                                    cell: layout.local(e.cell)?,
                                    value: e.value,
                                })
                            })
                            .collect::<Result<Vec<_>>>()?;
                        cells.sort_unstable_by_key(|e| e.cell);
                        live.restore(
                            cmd,
                            core::Delta {
                                world: &doc.world,
                                digest: &doc.base_digest,
                                revision: doc.revision,
                                cells: &cells,
                            },
                            &scratch.bounds,
                            &mut || false,
                        )?
                    }
                };
                r.state
                    .root
                    .store(std::sync::Arc::new(super::resident::Published::new(
                        commit.snapshot,
                        r.input,
                    )));
                Ok(commit.diff)
            })?;
            open.base.revision = diff.result;
            if let Some(mut ground) =
                _ecs.get_resource_mut::<crate::regional::AshfoxRegionalGround>()
            {
                ground.update(&resident, &diff);
            }
            #[cfg(feature = "render")]
            if !open.stream.query_only
                && let Some(pages) = open.picture.pages.as_mut()
            {
                resident.with(|r| {
                    let root = r.state.root.load();
                    if let Ok(mut view) = r.state.projection.lock()
                        && let Some(view) = view.as_mut()
                        && let Ok(draw) = view.consume(&root, &diff)
                    {
                        let _ = pages.project(_ecs, draw, &root, &diff, scale, &open.stream);
                    }
                });
            }
            #[cfg(feature = "render")]
            if diff.restored {
                open.picture.interiors.restore_poses();
            } else if !open.stream.query_only {
                for (cell, motion) in transitions {
                    open.picture.interiors.transition(cell, motion);
                }
            }
            open.collision.publish(
                _ecs,
                &open.base,
                open.voxels.as_ref().ok_or(Error::Unavailable)?.pin(),
            );
            Ok(open.base.clone())
        })
        .ok_or(Error::Unavailable)??;
    ecs.trigger(VoxelRevision(next.clone(), cues));
    Ok(next)
}
