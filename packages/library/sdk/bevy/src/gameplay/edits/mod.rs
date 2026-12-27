//! Block commands use absolute block coordinates. Permissions and live actor
//! bounds come from the host, including creatures without a collision binding.
use super::navigation::NavigationChange;
use crate::foundation::regional::{RegionalCompletion, RegionalRevision, RegionalTileRecord};
use bevy::math::DVec3;
use std::collections::BTreeSet;

/// A place requires air. A break requires the named material.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BlockAction {
    /// Remove a block.
    Break,
    /// Insert a block.
    Place,
}

/// One cell in a batch.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BlockEdit {
    /// World cell in blocks.
    pub cell: [i32; 3],
    /// Required transition.
    pub action: BlockAction,
    /// Source material identity.
    pub material: String,
}

/// One command, one revision.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BlockCommand {
    /// Includes the world name and generation.
    pub expected: RegionalRevision,
    /// Host correlation ID.
    pub command_id: String,
    /// Nonempty, distinct cells.
    pub changes: Vec<BlockEdit>,
}

pub use crate::streaming::regional::BlockPlacement;

/// In-memory result of the host compiler. Never persisted by the player.
pub struct BlockProduct {
    /// Next revision for all products.
    pub ticket: RegionalRevision,
    /// Command correlation.
    pub command_id: String,
    /// Additional light receivers and placement owners.
    pub columns: Vec<[i32; 2]>,
    /// Planned tile records.
    pub records: Vec<RegionalTileRecord>,
    /// Complete tile payloads.
    pub completed: Vec<RegionalCompletion>,
    /// Local replacements for affected instances.
    pub placements: Vec<BlockPlacement>,
}

/// Failure leaves all views at their last committed revision.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BlockFailure {
    /// Malformed input or inconsistent products.
    Invalid,
    /// Revision, generation or command mismatch.
    Stale,
    /// Exceeds the host or residency budget.
    Oversized,
    /// Permission denied.
    Denied,
    /// Occupied by a live body.
    Obstructed,
    /// Explicitly withdrawn.
    Cancelled,
    /// Source, allocation or upload failed.
    Unavailable,
}

/// Sample these inputs again at the fixed boundary before movement.
pub struct BlockAuthority<'a> {
    /// Maximum cells in one request.
    pub limit: usize,
    /// Side-effect-free host permission.
    pub permit: &'a dyn Fn(&BlockCommand) -> bool,
    /// Player and creature boxes in metres.
    pub occupants: &'a [NavigationChange],
}

/// Validated command and the columns to invalidate on success.
pub struct BlockTransaction {
    command: BlockCommand,
    bounds: Vec<NavigationChange>,
}

impl BlockTransaction {
    /// Capture the expected generation before starting any worker or upload.
    pub fn begin(
        command: BlockCommand,
        current: &RegionalRevision,
        meters: f64,
        host: &BlockAuthority<'_>,
    ) -> Result<Self, BlockFailure> {
        if command.command_id.trim().is_empty()
            || command.changes.is_empty()
            || !meters.is_finite()
            || meters <= 0.
            || host.limit == 0
        {
            return Err(BlockFailure::Invalid);
        }
        if command.changes.len() > host.limit {
            return Err(BlockFailure::Oversized);
        }
        if &command.expected != current || current.revision >= (1 << 53) - 1 {
            return Err(BlockFailure::Stale);
        }
        let mut unique = BTreeSet::new();
        let mut bounds = Vec::with_capacity(command.changes.len());
        for edit in &command.changes {
            if edit.material.trim().is_empty() || !unique.insert(edit.cell) {
                return Err(BlockFailure::Invalid);
            }
            let cell = DVec3::from_array(edit.cell.map(f64::from));
            bounds.push(NavigationChange {
                min: cell * meters,
                max: (cell + DVec3::ONE) * meters,
            });
        }
        let tx = Self { command, bounds };
        tx.check(current, host)?;
        Ok(tx)
    }

    /// Check current authority and occupancy. Face contact alone is allowed.
    pub fn check(
        &self,
        current: &RegionalRevision,
        host: &BlockAuthority<'_>,
    ) -> Result<(), BlockFailure> {
        if &self.command.expected != current {
            return Err(BlockFailure::Stale);
        }
        if !(host.permit)(&self.command) {
            return Err(BlockFailure::Denied);
        }
        for b in host.occupants {
            if !b.min.is_finite() || !b.max.is_finite() || !b.min.cmplt(b.max).all() {
                return Err(BlockFailure::Invalid);
            }
            if self
                .bounds
                .iter()
                .any(|c| b.min.cmplt(c.max).all() && b.max.cmpgt(c.min).all())
            {
                return Err(BlockFailure::Obstructed);
            }
        }
        Ok(())
    }

    /// The host cannot narrow the footprint of a batch.
    pub fn dependencies(&self, product: &BlockProduct) -> Result<Vec<[i32; 2]>, BlockFailure> {
        let mut ticket = self.command.expected.clone();
        ticket.revision += 1;
        if product.ticket != ticket || product.command_id != self.command.command_id {
            return Err(BlockFailure::Stale);
        }
        let mut columns: BTreeSet<_> = self
            .command
            .changes
            .iter()
            .map(|e| [e.cell[0], e.cell[2]])
            .collect();
        columns.extend(product.columns.iter().copied());
        Ok(columns.into_iter().collect())
    }
}

/// A receipt resolves once. Dropping it does not withdraw the command.
pub struct BlockReceipt {
    result: std::sync::mpsc::Receiver<Result<(BlockCommand, RegionalRevision), BlockFailure>>,
}

impl BlockReceipt {
    /// Pending while the old revision is visible. Consume once at the fixed step.
    pub fn poll(&self) -> Option<Result<(BlockCommand, RegionalRevision), BlockFailure>> {
        match self.result.try_recv() {
            Ok(result) => Some(result),
            Err(std::sync::mpsc::TryRecvError::Empty) => None,
            Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                Some(Err(BlockFailure::Unavailable))
            }
        }
    }
}

impl BlockTransaction {
    /// Queue verified products on the streaming owner's single publication path.
    /// Sample current permission and live occupants again just before publication.
    pub fn stage(
        self,
        world: &mut crate::AshfoxRegionalState,
        product: BlockProduct,
        sample: impl FnOnce(&BlockCommand) -> (bool, Vec<NavigationChange>) + Send + Sync + 'static,
    ) -> Result<BlockReceipt, BlockFailure> {
        use crate::{
            Navigation, foundation::regional::spatial::SpatialWorld,
            streaming::regional::RegionalChange,
        };
        if world.revision() != Some(&self.command.expected) {
            return Err(BlockFailure::Stale);
        }
        let columns = self.dependencies(&product)?;
        let (send, result) = std::sync::mpsc::channel();
        let rejected = send.clone();
        let cancelled = send.clone();
        let command = self.command.clone();
        let bounds = self
            .bounds
            .iter()
            .map(|b| NavigationChange {
                min: b.min,
                max: b.max,
            })
            .collect::<Vec<_>>();
        let ticket = product.ticket.clone();
        let change = RegionalChange {
            command_id: product.command_id,
            placements: product.placements,
            cancelled: std::sync::Arc::new(move || {
                let _ = cancelled.send(Err(BlockFailure::Cancelled));
            }),
            authorize: Box::new(move || {
                let (allowed, occupants) = sample(&self.command);
                self.check(
                    &self.command.expected,
                    &BlockAuthority {
                        limit: self.command.changes.len(),
                        permit: &|_| allowed,
                        occupants: &occupants,
                    },
                )
                .map_err(|e| {
                    let _ = rejected.send(Err(e));
                    format!("{e:?}")
                })
            }),
            committed: Box::new(move |ecs| {
                let epoch = ecs.resource::<SpatialWorld>().epoch();
                if let Some(mut nav) = ecs.get_resource_mut::<Navigation>() {
                    nav.edited(epoch, &bounds);
                }
                let _ = send.send(Ok((command, ticket)));
            }),
        };
        world
            .stage_change(
                product.ticket,
                &columns,
                product.records,
                product.completed,
                Some(change),
            )
            .map_err(|_| BlockFailure::Unavailable)?;
        Ok(BlockReceipt { result })
    }
}
