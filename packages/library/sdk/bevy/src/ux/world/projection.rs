use super::super::grid::Viewport;
use crate::ViewPose;
use bevy::math::DVec3;
use serde::Serialize;

/// A nameplate attached to a world anchor.
#[derive(Clone, Copy)]
pub struct WorldName {
    /// Normalized host value for the health clip.
    pub health: Option<f64>,
    /// Require a clear sight query.
    pub occlude: bool,
}
/// One committed target. Map its id to localized text.
#[derive(Clone, Copy)]
pub struct WorldAnchor {
    /// Stable per generation.
    pub id: u64,
    /// Absolute metres.
    pub point: DVec3,
    /// Larger values win.
    pub priority: i32,
    /// None for a waypoint.
    pub name: Option<WorldName>,
}
/// Sprite placement in logical pixels from top left.
#[derive(Serialize)]
pub struct WorldMarker {
    /// Target identity.
    pub id: u64,
    /// Horizontal centre.
    pub x: f64,
    /// Vertical centre.
    pub y: f64,
    /// Rounded range.
    pub blocks: f64,
    /// Degrees clockwise from centre in [-180,180).
    pub bearing: f64,
    /// Edge direction for a waypoint.
    pub pointer: Option<&'static str>,
    /// Current health clip value.
    pub health: Option<f64>,
}
/// One major mark. Label multiples of 90 with localized cardinals.
#[derive(Serialize)]
pub struct CompassTick {
    /// Horizontal centre.
    pub x: f64,
    /// Top.
    pub y: f64,
    /// Absolute heading.
    pub degrees: f64,
}
/// Visible marks for one camera.
#[derive(Serialize)]
pub struct WorldHudView {
    /// Degrees clockwise from -Z.
    pub heading: f64,
    /// Major marks, spaced by 32 logical pixels.
    pub ticks: Vec<CompassTick>,
    /// In priority order.
    pub markers: Vec<WorldMarker>,
    /// Sight tests used.
    pub queries: usize,
}
/// Retains winners across equal priority ties.
#[derive(Default)]
pub struct WorldHud {
    last: Vec<u64>,
}
fn pixel(n: f64) -> f64 {
    (n + 0.5).floor()
}
struct Projection {
    center: [f64; 2],
    safe: [f64; 4],
    focal: f64,
    heading: f64,
    near: f64,
    block_meters: f64,
}
impl Projection {
    fn project(&self, a: &WorldAnchor, delta: DVec3, local: DVec3) -> Option<WorldMarker> {
        let [cx, cy] = self.center;
        let [left, top, right, bottom] = self.safe;
        let (w, h) = if a.name.is_some() {
            (64., 20.)
        } else {
            (24., 12.)
        };
        let (l, t, r, b) = (left + w, top + h, right - w, bottom - h);
        if l > r || t > b || !delta.length_squared().is_finite() {
            return None;
        }
        let depth = -local.z;
        if depth < self.near && (a.name.is_some() || delta.length_squared() < self.near * self.near)
        {
            return None;
        }
        let plane = depth.max(self.near);
        let (dx, dy) = (local.x, -local.y);
        let mut x = cx + self.focal * dx / plane;
        let mut y = cy + self.focal * dy / plane;
        let mut pointer = None;
        let bearing =
            (delta.x.atan2(-delta.z).to_degrees() - self.heading + 180.).rem_euclid(360.) - 180.;
        if depth < self.near || x < l || x > r || y < t || y > b {
            if a.name.is_some() {
                return None;
            }
            let (sx, sy) = if depth < 0. {
                (if bearing < 0. { -1. } else { 1. }, 0.)
            } else {
                (dx, dy)
            };
            let tx = if sx == 0. {
                f64::INFINITY
            } else {
                ((if sx < 0. { l } else { r }) - cx) / sx
            };
            let ty = if sy == 0. {
                f64::INFINITY
            } else {
                ((if sy < 0. { t } else { b }) - cy) / sy
            };
            let scale = tx.min(ty);
            if !scale.is_finite() {
                return None;
            }
            x = (cx + sx * scale).clamp(l, r);
            y = (cy + sy * scale).clamp(t, b);
            pointer = Some(if tx <= ty {
                if sx < 0. { "left" } else { "right" }
            } else if sy < 0. {
                "up"
            } else {
                "down"
            });
        }
        Some(WorldMarker {
            id: a.id,
            x: pixel(x),
            y: pixel(y),
            blocks: pixel(delta.length() / self.block_meters),
            bearing,
            pointer,
            health: a.name.and_then(|n| n.health),
        })
    }
}
impl WorldHud {
    /// Use the resolved camera and nearest 128 committed candidates. Test
    /// visibility with the game's spatial query only for potential winners.
    pub fn present(
        &mut self,
        camera: &ViewPose,
        v: &Viewport,
        near: f64,
        block_meters: f64,
        anchors: &[WorldAnchor],
        mut visible: impl FnMut(&WorldAnchor) -> bool,
    ) -> WorldHudView {
        let s = v.scale;
        let [l, t, r, b] = v.insets;
        let (cx, cy) = (v.width / (2. * s), v.height / (2. * s));
        let (left, top, right, bottom) = (
            (l / s).ceil(),
            (t / s).ceil(),
            ((v.width - r) / s).floor(),
            ((v.height - b) / s).floor(),
        );
        let f = camera.forward;
        let side = f.cross(DVec3::Y).try_normalize().unwrap_or(DVec3::X);
        let up = side.cross(f);
        let heading = f.x.atan2(-f.z).to_degrees().rem_euclid(360.);
        let mid = pixel((left + right) / 2.);
        let base = (heading / 30.).floor() as i32;
        let ticks = (base - 3..=base + 3)
            .filter_map(|i| {
                let degrees = f64::from(i * 30);
                let x = pixel(mid + (degrees - heading) * 32. / 30.);
                ((x - mid).abs() <= 96_f64.min((right - left) / 2. - 8.)).then_some(CompassTick {
                    x,
                    y: top + 6.,
                    degrees: degrees.rem_euclid(360.),
                })
            })
            .collect();
        let projection = Projection {
            center: [cx, cy],
            safe: [left, top + 32., right, bottom],
            heading,
            near,
            block_meters,
            focal: cy / (camera.fov.to_radians() / 2.).tan(),
        };
        let mut sorted: Vec<_> = anchors.iter().take(128).collect();
        sorted.sort_unstable_by_key(|a| {
            (
                std::cmp::Reverse(a.priority),
                !self.last.contains(&a.id),
                a.id,
            )
        });
        let mut markers = Vec::<WorldMarker>::new();
        let mut queries = 0;
        for a in sorted {
            let delta = a.point - camera.position;
            let local = DVec3::new(delta.dot(side), delta.dot(up), -delta.dot(f));
            let Some(m) = projection.project(a, delta, local) else {
                continue;
            };
            if markers
                .iter()
                .any(|p| (p.x - m.x).abs() < 128. && (p.y - m.y).abs() < 40.)
            {
                continue;
            }
            if a.name.is_some_and(|n| n.occlude) {
                if queries >= 16 {
                    continue;
                }
                queries += 1;
                if !visible(a) {
                    continue;
                }
            }
            markers.push(m);
            if markers.len() == 16 {
                break;
            }
        }
        self.last.clear();
        self.last.extend(markers.iter().map(|m| m.id));
        WorldHudView {
            heading,
            ticks,
            markers,
            queries,
        }
    }
}

#[test]
fn camera_visibility_and_edge_policy() {
    let mut hud = WorldHud::default();
    let camera = ViewPose {
        position: DVec3::ZERO,
        forward: DVec3::NEG_Z,
        fov: 60.,
        camera_cut: false,
        hide_owner: false,
        occluded: false,
    };
    let v = Viewport {
        width: 360.,
        height: 480.,
        insets: [4.; 4],
        scale: 1.,
    };
    let name = Some(WorldName {
        health: Some(0.5),
        occlude: true,
    });
    for (point, label, visible, expected) in [
        (DVec3::Z, name, true, None),
        (DVec3::X, None, true, Some((332., Some("right")))),
        (DVec3::NEG_Z * 0.01, name, true, None),
        (DVec3::NEG_Z, name, false, None),
        (DVec3::NEG_Z, name, true, Some((180., None))),
        (DVec3::new(2., 0., -1.), name, true, None),
        (
            DVec3::new(2., 0., -1.),
            None,
            true,
            Some((332., Some("right"))),
        ),
    ] {
        let a = WorldAnchor {
            id: 1,
            priority: 0,
            point,
            name: label,
        };
        let view = hud.present(&camera, &v, 0.05, 1., &[a], |_| visible);
        assert_eq!(view.markers.first().map(|m| (m.x, m.pointer)), expected);
    }
}
