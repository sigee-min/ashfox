//! Portable fixed-step cuts. Storage and the isolated base factory belong to the host.
mod codec;
mod native;
use crate::{BlockAction, BlockCommand, BlockEdit, foundation::regional::RegionalRevision};
pub use codec::*;
pub use native::DeltaBindings;
use std::collections::{BTreeMap, BTreeSet};

/// A failed operation never replaces the live session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeltaError {
    /// Invalid field, graph or binding.
    Invalid,
    /// Byte or aggregate record budget exceeded.
    Oversized,
    /// Wrong base or revision.
    Stale,
    /// Unsettled transitions.
    Busy,
    /// The isolated world could not be built.
    Unavailable,
}
type Check<T> = Result<T, DeltaError>;
fn require(ok: bool) -> Check<()> {
    ok.then_some(()).ok_or(DeltaError::Invalid)
}

/// Immutable delivery and host authority. Validate bindings without side effects.
pub trait DeltaBase {
    /// Expected world, original digest and save cut. Generation is session-local.
    fn revision(&self) -> &RegionalRevision;
    /// Initial logical actors by stable ID.
    fn entities(&self) -> &BTreeMap<String, DeltaEntity>;
    /// Verify the immutable cell and material catalogue.
    fn cell(&self, cell: &DeltaCell) -> bool;
    /// Verify asset, action, motor, locator, role and capacity.
    fn entity(&self, row: &DeltaEntity, parent: Option<&DeltaEntity>) -> bool;
    /// Verify target identity and travel limits.
    fn interaction(&self, state: &DeltaInteraction) -> bool;
    /// Verify the event belongs to this action.
    fn window(&self, window: &DeltaWindow, owner: &DeltaEntity) -> bool;
}
fn ordered<T, K: Ord + ?Sized>(rows: &[T], key: impl Fn(&T) -> &K) -> Check<()> {
    require(rows.windows(2).all(|w| key(&w[0]) < key(&w[1])))
}
fn window_order(a: &DeltaWindow, b: &DeltaWindow) -> std::cmp::Ordering {
    (&a.id, &a.event, a.cycle)
        .cmp(&(&b.id, &b.event, b.cycle))
        .then_with(|| a.start.total_cmp(&b.start))
}
impl DeltaDocument {
    fn canonical(&mut self) {
        self.cells.sort_by_key(|c| c.cell);
        self.removed.sort();
        self.entities.sort_by(|a, b| a.id.cmp(&b.id));
        self.interactions.sort_by(|a, b| a.id.cmp(&b.id));
        self.sequences.sort_by(|a, b| a.id.cmp(&b.id));
        self.windows.sort_by(window_order);
        for w in &mut self.windows {
            w.targets.sort();
            w.features.sort();
        }
    }
    fn check<'a>(&'a self, base: &'a impl DeltaBase) -> Check<Vec<&'a DeltaEntity>> {
        let r = base.revision();
        if self.world != r.world || self.base_digest != r.base_digest || self.revision != r.revision
        {
            return Err(DeltaError::Stale);
        }
        let end = self.period * self.tick as f64;
        require(
            self.period > 0.
                && end.is_finite()
                && self.base_digest.len() == 64
                && self
                    .base_digest
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
        )?;
        self.check_order()?;
        require(self.revision > 0 || self.cells.is_empty())?;
        for c in &self.cells {
            require(c.before != c.after && base.cell(c))?;
        }
        self.resolve(base, end)
    }
    fn check_order(&self) -> Check<()> {
        ordered(&self.cells, |c| &c.cell)?;
        ordered(&self.removed, |s| s)?;
        ordered(&self.entities, |e| &e.id)?;
        ordered(&self.interactions, |e| &e.id)?;
        ordered(&self.sequences, |e| &e.id)?;
        require(
            self.windows
                .windows(2)
                .all(|w| window_order(&w[0], &w[1]).is_lt()),
        )?;
        for w in &self.windows {
            ordered(&w.targets, |s| s)?;
            ordered(&w.features, |s| s)?;
        }
        Ok(())
    }
    fn resolve<'a>(&'a self, base: &'a impl DeltaBase, end: f64) -> Check<Vec<&'a DeltaEntity>> {
        let mut actors: BTreeMap<_, _> = base.entities().iter().collect();
        for id in &self.removed {
            require(actors.remove(id).is_some())?;
        }
        for e in &self.entities {
            require(
                e.action
                    .as_ref()
                    .is_none_or(|a| a.time >= 0. && (a.looping || a.cycle == 0)),
            )?;
            require(!base.entities().contains_key(&e.id) || actors.contains_key(&e.id))?;
            actors.insert(&e.id, e);
        }
        for i in &self.interactions {
            require(i.revision > 0 && base.interaction(i))?;
        }
        for s in &self.sequences {
            require(s.sequence > 0 && actors.contains_key(&s.id))?;
        }
        for w in &self.windows {
            let owner = actors.get(&w.id).ok_or(DeltaError::Invalid)?;
            require(w.start >= 0. && w.start <= end && base.window(w, owner))?;
            require(w.targets.iter().all(|id| actors.contains_key(id)))?;
            require(w.projectile.is_some() == (w.kind == DeltaKind::ProjectileRelease))?;
            if let Some(p) = &w.projectile {
                require(
                    p.radius >= 0.
                        && p.lifetime > 0.
                        && (w.start + p.lifetime).is_finite()
                        && w.start + p.lifetime > end,
                )?;
            } else {
                require(owner.action.as_ref().is_some_and(|a| a.cycle == w.cycle))?;
            }
        }
        let mut done = BTreeSet::new();
        let mut ports = BTreeSet::new();
        let mut result = Vec::new();
        let mut path = Vec::new();
        for &row in actors.values() {
            let mut node = row;
            while done.insert(&node.id) {
                path.push(node);
                let parent = if let Some(l) = &node.link {
                    require(ports.insert((&l.parent, &l.socket)))?;
                    require(l.role != DeltaRole::Equipment || l.velocity == [0.; 3])?;
                    Some(*actors.get(&l.parent).ok_or(DeltaError::Invalid)?)
                } else {
                    None
                };
                let determinant =
                    bevy::math::DMat3::from_cols_array_2d(&node.frame.basis).determinant() as f32;
                require(determinant.is_finite() && determinant != 0. && base.entity(node, parent))?;
                let Some(p) = parent else { break };
                require(!done.contains(&p.id) || !path.iter().any(|e| e.id == p.id))?;
                node = p;
            }
            result.extend(path.drain(..).rev());
        }
        Ok(result)
    }
    /// Encode in canonical order, without touching host storage.
    pub fn serialize(&self) -> Check<Vec<u8>> {
        let mut doc = codec::decode(&codec::encode(self)?)?;
        doc.canonical();
        doc.check_order()?;
        codec::encode(&doc)
    }
    /// Reject noncanonical bytes before any native publication.
    pub fn validate(bytes: &[u8], base: &impl DeltaBase) -> Check<Self> {
        let doc = codec::decode(bytes)?;
        doc.check(base)?;
        Ok(doc)
    }
}

/// Reduce successful regional receipts to one change per absolute cell.
pub struct DeltaBlocks {
    revision: RegionalRevision,
    patch: BTreeMap<[i32; 3], DeltaCell>,
    cut: u64,
    pending: bool,
}
impl DeltaBlocks {
    /// Start from the current runtime revision and its validated sparse patch.
    pub fn new(revision: RegionalRevision, saved: Option<&DeltaDocument>) -> Check<Self> {
        if let Some(doc) = saved
            && (doc.world != revision.world || doc.base_digest != revision.base_digest)
        {
            return Err(DeltaError::Stale);
        }
        Ok(Self {
            cut: saved.map_or(revision.revision, |s| s.revision),
            revision,
            pending: false,
            patch: saved
                .into_iter()
                .flat_map(|s| &s.cells)
                .map(|c| (c.cell, c.clone()))
                .collect(),
        })
    }
    /// Call before staging an asynchronous command.
    pub fn begin(&mut self) -> Check<()> {
        if self.pending {
            return Err(DeltaError::Busy);
        }
        self.pending = true;
        Ok(())
    }
    /// Release the cut after a failed or cancelled receipt.
    pub fn cancelled(&mut self) {
        self.pending = false;
    }
    /// Consume only the successful result of BlockReceipt::poll.
    pub fn committed(&mut self, command: &BlockCommand, next: RegionalRevision) -> Check<()> {
        let mut expected = self.revision.clone();
        expected.revision = expected.revision.checked_add(1).ok_or(DeltaError::Stale)?;
        if self.cut >= (1 << 53) - 1 || command.expected != self.revision || next != expected {
            return Err(DeltaError::Stale);
        }
        let mut changes = BTreeMap::new();
        for e in &command.changes {
            let from = (e.action == BlockAction::Break).then(|| e.material.clone());
            let old = self.patch.get(&e.cell);
            require(!changes.contains_key(&e.cell) && old.is_none_or(|c| c.after == from))?;
            let before = old.map_or(from, |c| c.before.clone());
            let after = (e.action == BlockAction::Place).then(|| e.material.clone());
            changes.insert(
                e.cell,
                DeltaCell {
                    cell: e.cell,
                    before,
                    after,
                },
            );
        }
        for (key, c) in changes {
            if c.before == c.after {
                self.patch.remove(&key);
            } else {
                self.patch.insert(key, c);
            }
        }
        self.revision = next;
        self.cut += 1;
        self.pending = false;
        Ok(())
    }
    /// Absolute patch at the last accepted receipt.
    pub fn cells(&self) -> Vec<DeltaCell> {
        self.patch.values().cloned().collect()
    }
}

/// An isolated native session. Drop cleans up a rejected candidate.
pub trait DeltaCandidate: Sized {
    /// Read after fixed dispatch, returning Busy during any pending change.
    fn read(&self) -> Check<DeltaDocument>;
    /// Rebuild through ordinary BlockTransaction publication and wait for its receipt.
    fn publish(&mut self, batch: Vec<BlockEdit>) -> Check<()>;
    /// Bind a fresh identity, absolute frame and silent action.
    fn spawn(&mut self, entity: &DeltaEntity) -> Check<()>;
    /// Resolve a socket after all identities have been created.
    fn attach(&mut self, entity: &DeltaEntity) -> Check<()>;
    /// Publish remaining gameplay owners and check the resulting cut.
    fn finish(&mut self, document: &DeltaDocument) -> Check<()>;
    /// Capture one settled, owned cut.
    fn snapshot(&self, base: &impl DeltaBase) -> Check<DeltaDocument> {
        let mut doc = self.read()?;
        codec::encode(&doc)?;
        doc.canonical();
        doc.check(base)?;
        Ok(doc)
    }
    /// Build a private native session, then exchange ownership once.
    fn restore(
        &mut self,
        bytes: &[u8],
        base: &impl DeltaBase,
        open: impl FnOnce() -> Check<Self>,
    ) -> Check<Self> {
        let doc = codec::decode(bytes)?;
        let actors = doc.check(base)?;
        let old = self.read()?;
        if old.world != doc.world || old.base_digest != doc.base_digest {
            return Err(DeltaError::Stale);
        }
        let mut next = open()?;
        for action in [BlockAction::Break, BlockAction::Place] {
            let batch: Vec<_> = doc
                .cells
                .iter()
                .filter_map(|c| {
                    let material = if action == BlockAction::Break {
                        &c.before
                    } else {
                        &c.after
                    };
                    Some(BlockEdit {
                        cell: c.cell,
                        action,
                        material: material.clone()?,
                    })
                })
                .collect();
            if !batch.is_empty() {
                next.publish(batch)?;
            }
        }
        for row in &actors {
            next.spawn(row)?;
        }
        for row in actors {
            if row.link.is_some() {
                next.attach(row)?;
            }
        }
        next.finish(&doc)?;
        let built = next.read()?;
        if built.world != doc.world
            || built.base_digest != doc.base_digest
            || built.revision != doc.revision
            || built.tick != doc.tick
            || built.period != doc.period
        {
            return Err(DeltaError::Stale);
        }
        Ok(std::mem::replace(self, next))
    }
}
