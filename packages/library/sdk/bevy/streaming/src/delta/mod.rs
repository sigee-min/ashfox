//! Portable fixed-step cuts. Storage and the isolated base factory belong to the host.
mod codec;
use ashfox_bevy_foundation::regional::RegionalRevision;
pub use codec::*;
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
    /// A full application save was supplied to a voxel-only operation.
    ApplicationContent,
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
    /// Validate a canonical document and return actors in parent-first order.
    pub fn check<'a>(&'a self, base: &'a impl DeltaBase) -> Check<Vec<&'a DeltaEntity>> {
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

    /// Extract the canonical voxel cut of a validated full save.
    pub fn voxel_projection(&self) -> Check<Vec<u8>> {
        Self {
            world: self.world.clone(),
            base_digest: self.base_digest.clone(),
            revision: self.revision,
            cells: self.cells.clone(),
            tick: 0,
            period: 1.,
            removed: vec![],
            entities: vec![],
            interactions: vec![],
            sequences: vec![],
            windows: vec![],
        }
        .serialize()
    }

    pub(crate) fn read_cut(bytes: &[u8]) -> Check<Self> {
        let doc = decode(bytes)?;
        if doc.tick != 0
            || doc.period != 1.
            || !doc.removed.is_empty()
            || !doc.entities.is_empty()
            || !doc.interactions.is_empty()
            || !doc.sequences.is_empty()
            || !doc.windows.is_empty()
        {
            return Err(DeltaError::ApplicationContent);
        }
        doc.check_order()?;
        require(
            (doc.revision != 0 || doc.cells.is_empty())
                && doc.cells.iter().all(|c| c.before != c.after),
        )?;
        Ok(doc)
    }

    /// Replace only the voxel cut, preserving the application's fixed-step state.
    pub fn with_voxel_cut(mut self, bytes: &[u8]) -> Check<Self> {
        let cut = Self::read_cut(bytes)?;
        if cut.world != self.world || cut.base_digest != self.base_digest {
            return Err(DeltaError::Stale);
        }
        self.cells = cut.cells;
        self.revision = cut.revision;
        Ok(self)
    }
}
