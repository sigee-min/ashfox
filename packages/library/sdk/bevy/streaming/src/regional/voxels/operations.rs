//! Atomic regional edits in absolute block coordinates.
use super::{
    Layout,
    core::{self, Bounds, Cell, Command, Edit, Error, Lighting, Revision},
};
use crate::{
    delta::{DeltaCell, DeltaDocument, DeltaError},
    regional::AshfoxRegionalState,
};
use ashfox_bevy_foundation::regional::RegionalRevision;
use bevy::prelude::{Event, Mut, World};

/// A material precondition on break, or a material to place into air.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum VoxelAction {
    /// Remove the named block.
    Break,
    /// Fill one empty cell.
    Place,
}

/// One change in a regional batch.
#[derive(Clone, Copy, Debug)]
pub struct VoxelEdit<'a> {
    /// Signed absolute block coordinates.
    pub cell: [i32; 3],
    /// Operation and occupancy precondition.
    pub action: VoxelAction,
    /// Logical name in the linked catalogue.
    pub material: &'a str,
}

/// Emitted once after all consumers see the committed revision.
#[derive(Event, Debug)]
pub struct VoxelRevision(pub RegionalRevision);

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
        changes: &[VoxelEdit],
        occupants: &[Bounds],
    ) -> Result<RegionalRevision>;
    /// Serialize the current AFXD v1 voxel cut for application-owned storage.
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
        Ok(owner.unwrap_or(Cell(0, [x, y, z])))
    }
    pub(crate) fn absolute(&self, cell: Cell) -> Result<[i32; 3]> {
        let i = self.tiles.partition_point(|t| t.placement.id < cell.0);
        let p = self.tiles.get(i).ok_or(Error::Unavailable)?.placement;
        let [x, y, z] = p.world_cell(cell.1)?;
        Ok([x, y.div_euclid(2), z])
    }
    fn base(&self, cell: Cell) -> Result<u16> {
        let (key, i) = core::address(cell.1);
        let at = self
            .tiles
            .binary_search_by_key(&(cell.0, key), |t| (t.placement.id, t.key))
            .map_err(|_| Error::Unavailable)?;
        Ok(self.tiles[at].base.ok_or(Error::Unavailable)?[i])
    }
}

impl AshfoxRegionalState {
    /// Identity of the current regional generation and edit ordinal.
    pub fn revision(&self) -> Option<&RegionalRevision> {
        Some(&self.open.as_ref()?.base)
    }
    /// Read the committed geometry, light, collision and navigation in block units.
    pub fn voxels<T>(&self, read: impl FnOnce(&core::World) -> T) -> Option<T> {
        let live = self.open.as_ref()?.voxels.as_ref()?.live.read().ok()?;
        Some(read(live.borrow_world()))
    }
    /// Resolve an absolute cell for light, route and anchor queries.
    pub fn voxel_cell(&self, at: [i32; 3]) -> Result<Cell> {
        let resident = self
            .open
            .as_ref()
            .and_then(|o| o.voxels.as_ref())
            .ok_or(Error::Unavailable)?
            .live
            .read()
            .map_err(|_| Error::Unavailable)?;
        let l = resident.borrow_layout();
        let cell = l.local(at)?;
        l.base(cell)?;
        Ok(cell)
    }
}

enum Change<'a> {
    Batch(&'a [VoxelEdit<'a>]),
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
        changes: &[VoxelEdit],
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
        let resident = open
            .voxels
            .as_ref()
            .ok_or(Error::Unavailable)?
            .live
            .read()
            .map_err(|_| Error::Unavailable)?;
        let layout = resident.borrow_layout();
        let live = resident.borrow_world();
        let cells = live
            .delta()
            .map(|e| {
                Ok(DeltaCell {
                    cell: layout.absolute(e.cell)?,
                    before: e.before.map(str::to_owned),
                    after: e.after.map(str::to_owned),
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

fn publish(
    ecs: &mut World,
    expected: &RegionalRevision,
    change: Change,
    occupants: &[Bounds],
) -> Result<RegionalRevision> {
    let next = ecs
        .try_resource_scope(|_ecs, mut state: Mut<AshfoxRegionalState>| -> Result<_> {
            let open = state.open.as_mut().ok_or(Error::Unavailable)?;
            if &open.base != expected {
                return Err(Error::Stale.into());
            }
            let mut resident = open
                .voxels
                .as_ref()
                .ok_or(Error::Unavailable)?
                .live
                .try_write()
                .map_err(|_| Error::Unavailable)?;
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
            open.base.revision = resident.with_mut(|r| -> Result<u64> {
                let layout = r.layout;
                let live = r.world;
                let pending = match change {
                    Change::Batch(batch) => {
                        if batch.len() > super::BUDGET.edits {
                            return Err(Error::Capacity.into());
                        }
                        scratch.edits.clear();
                        for e in batch {
                            let cell = layout.local(e.cell)?;
                            let before = live.cell(cell)?;
                            let after = match e.action {
                                VoxelAction::Break if live.logical(before) == Some(e.material) => 0,
                                VoxelAction::Place if before == 0 => {
                                    live.resolve(Some(e.material), layout.base(cell)?)?
                                }
                                _ => return Err(Error::Stale.into()),
                            };
                            scratch.edits.push(Edit {
                                cell,
                                before,
                                after,
                            });
                        }
                        live.stage(cmd, &scratch.edits, &scratch.bounds, &mut || false)?
                    }
                    Change::Restore(doc) => {
                        let mut cells = doc
                            .cells
                            .iter()
                            .map(|e| {
                                Ok(core::DeltaCell {
                                    cell: layout.local(e.cell)?,
                                    before: e.before.as_deref(),
                                    after: e.after.as_deref(),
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
                #[cfg(feature = "render")]
                if !open.stream.query_only {
                    return Ok(open
                        .picture
                        .pages
                        .as_mut()
                        .ok_or(Error::Unavailable)?
                        .commit(
                            _ecs,
                            pending,
                            &layout.tiles,
                            &scratch.bounds,
                            scale,
                            &open.stream,
                        )?);
                }
                let n = pending.dirty().len();
                Ok(pending.commit(n, &scratch.bounds)?.revision)
            })?;
            if let Some(mut ground) =
                _ecs.get_resource_mut::<crate::regional::AshfoxRegionalGround>()
            {
                ground.refresh(&resident);
            }
            drop(resident);
            open.collision.publish(_ecs, &open.base);
            #[cfg(feature = "render")]
            if let Some(cells) = &open.voxels {
                open.picture.interiors.sync_anchors(_ecs, cells);
            }
            Ok(open.base.clone())
        })
        .ok_or(Error::Unavailable)??;
    ecs.trigger(VoxelRevision(next.clone()));
    Ok(next)
}
