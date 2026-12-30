//! Conservative primary-view visibility in the current placement's block grid.
use crate::{Bounds, Cell, Demand, Placement, Point, World};

const RANGE: i32 = 4;
const PAD: f64 = 0.001;

#[derive(Clone, Copy)]
struct Cone {
    low: [f64; 2],
    high: [f64; 2],
}

impl Cone {
    const FULL: Self = Self {
        low: [-1.; 2],
        high: [1.; 2],
    };
    const EMPTY: Self = Self {
        low: [1.; 2],
        high: [-1.; 2],
    };

    fn empty(self) -> bool {
        self.low[0] > self.high[0] || self.low[1] > self.high[1]
    }
}

/// The six dominant-axis cones partition all sight lines. Their edges overlap.
/// A bound can only be rejected beyond every intervening slice on its ray.
pub struct RoomView {
    frame: Placement,
    eye: Point,
    cones: [Cone; 6],
}

impl RoomView {
    pub fn intersects(&self, bounds: Bounds) -> bool {
        let a = self.frame.local(bounds.min);
        let b = self.frame.local(bounds.max);
        let low: Point = core::array::from_fn(|i| a[i].min(b[i]) - self.eye[i] - PAD);
        let high: Point = core::array::from_fn(|i| a[i].max(b[i]) - self.eye[i] + PAD);
        let reach = f64::from(RANGE) + 0.5;
        if (0..3).all(|i| low[i] <= reach && high[i] >= -reach) {
            return true;
        }
        self.cones.iter().enumerate().any(|(d, cone)| {
            if cone.empty() {
                return false;
            }
            let axis = d / 2;
            let (near, far) = if d % 2 == 0 {
                (low[axis], high[axis])
            } else {
                (-high[axis], -low[axis])
            };
            let near = near.max(reach);
            far >= near
                && (0..2).all(|j| {
                    let i = (axis + 1 + j) % 3;
                    let (l, h) = (cone.low[j], cone.high[j]);
                    low[i] <= (h * far).max(h * near) && high[i] >= (l * far).min(l * near)
                })
        })
    }
}

impl World<'_> {
    /// Only solid, drawn full cubes certify occlusion. Dynamic models (including
    /// moving doors), partial shapes, cutouts and glass always pass coverage.
    fn blocker(&self, cell: Cell) -> Option<bool> {
        let (key, index) = cell.address();
        let Some(i) = self.lookup(key).ok()? else {
            return Some(false);
        };
        if self.tile(i)?.demand != Demand::Draw {
            return None;
        }
        let id = self.ids(i)[index];
        Some(
            id != 0
                && self.blocks[id as usize - 1]
                    .palette
                    .and_then(|p| p.state(self.blocks[id as usize - 1].state))
                    .is_some_and(|s| s.opaque),
        )
    }

    pub fn room_view(&self, owner: u64, eye: Point) -> Option<RoomView> {
        let frame = self.frame(owner).ok()?;
        let eye = frame.local(eye);
        if eye.iter().any(|x| !x.is_finite() || x.abs() > 1e9) {
            return None;
        }
        let origin = Cell(
            owner,
            eye.map(|x| x as i32 - i32::from(x < x as i32 as f64)),
        );
        if self.cell(origin).ok()? != 0 {
            return None;
        }
        let mut cones = [Cone::FULL; 6];
        // Try the roof first. Outside, one open direction ends the query.
        for d in [2, 3, 0, 1, 4, 5] {
            let axis = d / 2;
            let sign = if d % 2 == 0 { 1 } else { -1 };
            let mut layer = origin;
            for _ in 0..RANGE {
                layer.1[axis] += sign;
                // Sample just inside the facing surface. Ignore any cube
                // close enough to intersect the supported near clip plane.
                let depth = (f64::from(layer.1[axis]) + 0.5 - eye[axis]).abs() - 0.49;
                if depth < 0.75 {
                    continue;
                }
                cones[d] = self.clip_layer(layer, axis, eye, depth, cones[d])?;
                if cones[d].empty() {
                    break;
                }
            }
            if cones[d].low == Cone::FULL.low && cones[d].high == Cone::FULL.high {
                return None;
            }
        }
        Some(RoomView { frame, eye, cones })
    }

    // Advance monotonically, so cycles cannot revisit a layer. The envelope
    // includes every path through the plane, even across disconnected rooms.
    fn clip_layer(
        &self,
        mut cell: Cell,
        axis: usize,
        eye: Point,
        depth: f64,
        cone: Cone,
    ) -> Option<Cone> {
        let u = (axis + 1) % 3;
        let v = (axis + 2) % 3;
        let range = |i: usize, j: usize| {
            let floor = |x: f64| x as i32 - i32::from(x < x as i32 as f64);
            floor(eye[i] + depth * cone.low[j] - PAD)..=floor(eye[i] + depth * cone.high[j] + PAD)
        };
        let mut next = Cone::EMPTY;
        for y in range(v, 1) {
            cell.1[v] = y;
            for x in range(u, 0) {
                cell.1[u] = x;
                if self.blocker(cell)? {
                    continue;
                }
                for (j, i) in [u, v].into_iter().enumerate() {
                    let a = f64::from(cell.1[i]) - eye[i];
                    next.low[j] = next.low[j].min((a - PAD) / depth).max(cone.low[j]);
                    next.high[j] = next.high[j].max((a + 1. + PAD) / depth).min(cone.high[j]);
                }
            }
        }
        Some(next)
    }
}
