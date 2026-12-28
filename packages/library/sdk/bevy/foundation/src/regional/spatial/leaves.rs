//! Rigid local deltas shared by logical residency, joint entities and portal transport.
use super::{BTreeMap, DMat3, Frame, GameSolid, Layer, SpatialBody, SpatialBox, V};
use crate::regional::{LeafMotion, RegionalLeaf, RoomOpeningRecord};

/// A single gameplay sample, accepted only against a live placement revision.
pub struct StructurePose<'a> {
    /// Stable placement identity.
    pub placement: &'a str,
    /// Regional world epoch.
    pub generation: u64,
    /// Last observed placement revision.
    pub expected_revision: u64,
    /// Local leaf id.
    pub leaf: &'a str,
    /// Degrees or sixteenths, zero is closed.
    pub value: f64,
}

/// Fractional cover in room sixteenths. The authored record stays unchanged.
#[derive(Clone, Debug)]
pub struct Aperture {
    /// Area of the uncovered union.
    pub clear_area: f64,
    /// Static and projected blockers.
    pub blockers: Vec<[f64; 6]>,
}
/// One immutable binding with its current local transform.
#[derive(Clone, Debug)]
pub struct LeafFrame {
    spec: RegionalLeaf,
    rest: Frame,
    boxes: Vec<[f64; 6]>,
    /// Delta after the model bind or before the grid dequantization transform.
    pub delta: Frame,
    origin: V,
}
/// The placement-local pose, independent of native residency.
#[derive(Clone, Default, Debug)]
pub struct StructureLeaves {
    /// Joint deltas by stable id.
    pub frames: BTreeMap<String, LeafFrame>,
}
impl StructureLeaves {
    /// Resolve spatial frames and local boxes once for this archetype.
    pub fn bind(leaves: &[RegionalLeaf], body: &SpatialBody) -> Option<Self> {
        let mut frames = BTreeMap::new();
        for spec in leaves {
            let rest = *body.frames.get(&spec.id)?;
            let boxes: Vec<_> = spec.cover.clone().unwrap_or_else(|| {
                body.boxes
                    .iter()
                    .filter_map(|SpatialBox(layer, _, x, y, z, u, v, w, key)| {
                        (*layer == Layer::Door && key.as_ref() == Some(&spec.id))
                            .then_some([*x, *y, *z, *u, *v, *w])
                    })
                    .collect()
            });
            let model = body.solids.iter().any(|s| match s {
                GameSolid::Box { bone, .. } | GameSolid::Convex { bone, .. } => bone == &spec.id,
            });
            if !boxes.is_empty() && model {
                return None;
            }
            frames.insert(
                spec.id.clone(),
                LeafFrame {
                    spec: spec.clone(),
                    rest,
                    boxes,
                    delta: Frame::IDENTITY,
                    origin: spec.pivot.into(),
                },
            );
        }
        Some(Self { frames })
    }
    /// Apply a validated sample in local space.
    pub(super) fn sample(&mut self, id: &str, value: f64, meters: f64) -> Option<()> {
        let leaf = self.frames.get_mut(id)?;
        let axis = V::from(leaf.spec.axis);
        let d = value - leaf.spec.rest;
        let (rotation, shift) = match leaf.spec.motion {
            LeafMotion::Slide => (DMat3::IDENTITY, axis * d),
            LeafMotion::Hinge => (DMat3::from_axis_angle(axis, d.to_radians()), V::ZERO),
        };
        leaf.origin = V::from(leaf.spec.pivot) + shift;
        let pivot = if leaf.boxes.is_empty() {
            V::ZERO
        } else {
            V::from(leaf.rest.pos) / meters
        };
        leaf.delta = Frame {
            pos: (pivot + shift / 16. - rotation * pivot).into(),
            basis: rotation.to_cols_array_2d(),
        };
        Some(())
    }
    /// Clip projected boxes and integrate the complement of their union once.
    pub fn effective_opening(&self, op: &RoomOpeningRecord) -> Aperture {
        let u = if op.outward[0] == 0 { 0 } else { 2 };
        let rect = op.rect.map(f64::from);
        let mut blockers: Vec<_> = op.blockers.iter().map(|b| b.map(f64::from)).collect();
        for id in &op.leaf_ids {
            let leaf = &self.frames[id];
            for b in &leaf.boxes {
                let mut clip = rect;
                for a in [u, 1] {
                    let mut lo = leaf.origin[a];
                    let mut hi = lo;
                    for (i, col) in leaf.delta.basis.iter().enumerate() {
                        let (p, q) = (col[a] * b[i], col[a] * b[i + 3]);
                        lo += p.min(q);
                        hi += p.max(q);
                    }
                    clip[a] = rect[a].max(lo);
                    clip[a + 3] = rect[a + 3].min(hi);
                }
                if clip[u] < clip[u + 3] && clip[1] < clip[4] {
                    blockers.push(clip)
                }
            }
        }
        let mut edges = vec![rect[u], rect[u + 3]];
        let mut by_y = Vec::new();
        for b in &blockers {
            edges.extend([b[u], b[u + 3]]);
            by_y.push(b);
        }
        edges.sort_by(f64::total_cmp);
        by_y.sort_by(|a, b| a[1].total_cmp(&b[1]));
        let mut clear_area = 0.;
        for pair in edges.windows(2) {
            let (x, end) = (pair[0], pair[1]);
            if x < rect[u] || end > rect[u + 3] {
                continue;
            }
            let mut y = rect[1];
            for b in &by_y {
                if b[u] > x || b[u + 3] < end {
                    continue;
                }
                clear_area += (end - x) * (b[1].min(rect[4]) - y).max(0.);
                y = y.max(b[4]);
            }
            clear_area += (end - x) * (rect[4] - y).max(0.);
        }
        Aperture {
            clear_area,
            blockers,
        }
    }
}
impl LeafFrame {
    /// Maximum number of projected blockers from this leaf.
    pub fn box_count(&self) -> usize {
        self.boxes.len()
    }
    pub(super) fn local(&self, meters: f64) -> Frame {
        if self.boxes.is_empty() {
            return self.rest.compose(self.delta);
        }
        Frame {
            pos: (self.delta.point(V::from(self.rest.pos) / meters) * meters).into(),
            ..self.delta
        }
    }
}
