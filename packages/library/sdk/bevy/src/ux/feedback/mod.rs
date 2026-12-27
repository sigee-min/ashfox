//! Bounded feedback for one view. Supply committed host ticks and current camera yaw.
mod entry;
use super::grid::Viewport;
pub use entry::*;
use serde::{Deserialize, Serialize};

/// Persistent survival slot or timed status, in host tie-break order.
#[derive(Clone, Deserialize, Serialize)]
pub struct FeedbackStatus {
    /// Stable host skin and label key.
    pub id: String,
    /// Authoritative quantity.
    pub stack: u64,
    /// Higher values display first.
    pub priority: i32,
    /// Exclusive host tick, absent for persistent slots.
    pub expires: Option<u64>,
}
/// Current committed state and presentation preferences.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackFrame {
    /// Host simulation tick.
    pub tick: u64,
    /// Active camera yaw in radians, zero facing -Z.
    pub yaw: f64,
    /// Physical view and safe insets.
    pub viewport: Viewport,
    /// One entry per stable identity.
    pub status: Vec<FeedbackStatus>,
    /// Current survival value.
    pub health: f64,
    /// Inclusive host warning threshold.
    pub threshold: f64,
    /// Suppress pulsing and fading.
    #[serde(default)]
    pub reduced_motion: bool,
    /// Select the host's high contrast skin.
    #[serde(default)]
    pub high_contrast: bool,
    /// Overlay opacity, full by default.
    pub opacity: Option<f64>,
}
/// Logical sprite placement from the viewport origin.
#[derive(Clone, Copy, Serialize)]
pub struct Ribbon {
    /// Left edge.
    pub x: f64,
    /// Top edge.
    pub y: f64,
    /// Width.
    pub w: f64,
    /// Height.
    pub h: f64,
}
/// Bind the localized label and icon by stable identity.
#[derive(Serialize)]
pub struct FeedbackRow {
    /// Skin and label key.
    pub id: String,
    /// Committed count.
    pub stack: u64,
    /// Ribbon placement.
    #[serde(flatten)]
    pub bounds: Ribbon,
}
/// Center the selected arc on this point.
#[derive(Serialize)]
pub struct HitMarker {
    /// Event identity.
    pub id: u64,
    /// Horizontal center.
    pub x: f64,
    /// Vertical center.
    pub y: f64,
    /// Standard north arc or flank placement for SpriteView.
    pub bounds: Ribbon,
    /// Cardinal sprite role.
    pub side: &'static str,
    /// Host-normalized intensity.
    pub severity: f64,
    /// Use the dim pose.
    pub dim: bool,
}
/// One sprite overlay submission. The host binds the pack and localized text.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackView {
    /// Overlay opacity.
    pub opacity: f64,
    /// Use high contrast labels.
    pub high_contrast: bool,
    /// Safe nine-slice warning bounds when active.
    pub vignette: Option<Ribbon>,
    /// Use pulse instead of quiet.
    pub pulse: bool,
    /// Single-line chat or command ribbon.
    pub field: Option<Ribbon>,
    /// Prioritized status rows.
    pub status: Vec<FeedbackRow>,
    /// Most recent rewards.
    pub pickups: Vec<FeedbackRow>,
    /// Reprojected world bearings.
    pub hits: Vec<HitMarker>,
}
struct Pickup {
    id: String,
    stack: u64,
    first: u64,
    last: u64,
}
struct Hit {
    id: u64,
    tick: u64,
    angle: f64,
    severity: f64,
}
/// One host ID sequence for confirmed events. The latest 128 IDs may arrive
/// out of order. Older IDs remain retired even after their visuals expire.
#[derive(bevy::prelude::Resource)]
pub struct Feedback {
    rate: u64,
    tick: u64,
    newest: u64,
    seen: [Option<u64>; 128],
    pickups: Vec<Pickup>,
    hits: Vec<Hit>,
    disposed: bool,
}
impl Feedback {
    /// Use the simulation tick rate.
    pub fn new(rate: u64) -> Self {
        assert!(rate > 0);
        Self {
            rate,
            tick: 0,
            newest: 0,
            seen: [None; 128],
            pickups: vec![],
            hits: vec![],
            disposed: false,
        }
    }
    fn accept(&mut self, id: u64) -> bool {
        let slot = &mut self.seen[id as usize % 128];
        if self.disposed || self.newest.saturating_sub(id) >= 128 || *slot == Some(id) {
            return false;
        }
        self.newest = self.newest.max(id);
        *slot = Some(id);
        true
    }
    /// Share item keys only between stack-compatible rewards.
    pub fn pickup(&mut self, id: u64, tick: u64, item: &str, stack: u64) {
        if !self.accept(id) || self.tick.saturating_sub(tick) >= self.rate.saturating_mul(3) {
            return;
        }
        if let Some(p) = self
            .pickups
            .iter_mut()
            .find(|p| p.id == item && tick.max(p.last) - tick.min(p.first) <= self.rate)
        {
            p.first = p.first.min(tick);
            p.last = p.last.max(tick);
            p.stack = p.stack.saturating_add(stack);
        } else {
            self.pickups.push(Pickup {
                id: item.into(),
                stack,
                first: tick,
                last: tick,
            });
        }
        self.pickups.sort_by_key(|p| std::cmp::Reverse(p.last));
        self.pickups.truncate(4);
    }
    /// XZ vector from player to attacker. Severity is host-normalized.
    pub fn hit(&mut self, id: u64, tick: u64, [x, z]: [f64; 2], severity: f64) {
        if !self.accept(id) || (x == 0. && z == 0.) || self.tick.saturating_sub(tick) >= self.rate {
            return;
        }
        self.hits.push(Hit {
            id,
            tick,
            angle: x.atan2(-z),
            severity,
        });
        self.hits.sort_by(|a, b| {
            b.tick
                .cmp(&a.tick)
                .then_with(|| b.severity.total_cmp(&a.severity))
                .then(b.id.cmp(&a.id))
        });
        self.hits.truncate(4);
    }
    fn markers(&self, f: &FeedbackFrame, safe: Ribbon) -> Vec<HitMarker> {
        let size = safe.w.min(safe.h);
        if size < 128. {
            return vec![];
        }
        self.hits
            .iter()
            .enumerate()
            .map(|(i, p)| {
                let (dx, c) = (p.angle + f.yaw).sin_cos();
                let dy = -c;
                let radius = 72f64.min(size / 2. - 24.) - i as f64 * 9.;
                let side = if dx.abs() > dy.abs() {
                    if dx > 0. { "right" } else { "left" }
                } else if dy > 0. {
                    "bottom"
                } else {
                    "top"
                };
                let x = safe.x + safe.w / 2. + dx * radius;
                let y = safe.y + safe.h / 2. + dy * radius;
                let (ax, ay) = match side {
                    "top" => (24., 8.),
                    "bottom" => (24., 40.),
                    "left" => (8., 24.),
                    _ => (40., 24.),
                };
                HitMarker {
                    id: p.id,
                    x,
                    y,
                    side,
                    bounds: Ribbon {
                        x: (x - ax).round(),
                        y: (y - ay).round(),
                        w: 48.,
                        h: if side == "top" { 16. } else { 48. },
                    },
                    severity: p.severity,
                    dim: !f.high_contrast
                        && !f.reduced_motion
                        && self.tick.saturating_sub(p.tick) as f64 >= 0.75 * self.rate as f64,
                }
            })
            .collect()
    }
    /// Present without advancing a separate clock. Reuse the same tick during pause.
    pub fn present(&mut self, f: &FeedbackFrame) -> FeedbackView {
        let v = &f.viewport;
        let [l, t, r, b] = v.insets;
        let x = l / v.scale;
        let y = t / v.scale;
        let w = ((v.width - l - r) / v.scale).max(0.);
        let h = ((v.height - t - b) / v.scale).max(0.);
        let safe = Ribbon { x, y, w, h };
        self.tick = self.tick.max(f.tick);
        self.pickups
            .retain(|p| self.tick.saturating_sub(p.last) < self.rate.saturating_mul(3));
        self.hits
            .retain(|p| self.tick.saturating_sub(p.tick) < self.rate);
        let width = ((w - 4.) / 2.).floor().min(168.);
        let active = !self.disposed && width >= 24.;
        let rows = if active {
            (((h - 128.) / 56.) as usize).min(4)
        } else {
            0
        };
        let mut slots: Vec<&FeedbackStatus> = Vec::with_capacity(rows + 1);
        for slot in &f.status {
            if slot.expires.is_some_and(|e| e <= self.tick) {
                continue;
            }
            let index = slots.partition_point(|s| s.priority >= slot.priority);
            if index < rows {
                slots.insert(index, slot);
                slots.truncate(rows);
            }
        }
        let row = |i: usize, id: &str, stack, x| FeedbackRow {
            id: id.into(),
            stack,
            bounds: Ribbon {
                x,
                y: y + i as f64 * 28.,
                w: width,
                h: 24.,
            },
        };
        let warning = f.health <= f.threshold && !self.disposed && w.min(h) >= 64.;
        FeedbackView {
            opacity: f.opacity.unwrap_or(1.).clamp(0., 1.),
            high_contrast: f.high_contrast,
            vignette: warning.then_some(safe),
            pulse: warning
                && !f.reduced_motion
                && self.tick % self.rate.saturating_mul(2) < self.rate.div_ceil(2),
            field: (active && h >= 24.).then_some(Ribbon {
                x,
                y: y + h - 24.,
                w: w.min(360.),
                h: 24.,
            }),
            status: slots
                .into_iter()
                .enumerate()
                .map(|(i, s)| row(i, &s.id, s.stack, x))
                .collect(),
            pickups: self
                .pickups
                .iter()
                .take(rows)
                .enumerate()
                .map(|(i, p)| row(i, &p.id, p.stack, x + w - width))
                .collect(),
            hits: self.markers(f, safe),
        }
    }
    /// Retire this view and clear pending effects.
    pub fn dispose(&mut self) {
        self.disposed = true;
        self.seen.fill(None);
        self.hits.clear();
        self.pickups.clear();
    }
}
