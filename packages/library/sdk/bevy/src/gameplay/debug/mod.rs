//! Client-only inspection of the fixed step. Submit once after publication.
use crate::{
    BlockCommand, CombatSphere,
    foundation::regional::{
        RegionalRevision,
        spatial::{Frame, Path, Probe, SpatialQuery},
    },
};
use bevy::{
    camera::visibility::NoFrustumCulling,
    light::NotShadowCaster,
    math::{DMat3, DQuat, DVec3 as V},
    mesh::PrimitiveTopology,
    prelude::*,
};

/// Independently selectable geometry.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum DebugLayer {
    /// Posed spatial features.
    Solids,
    /// Query or combat normals.
    Contacts,
    /// Accepted probes.
    Sweeps,
    /// Published socket axes.
    Sockets,
    /// Supported capacity.
    Seats,
    /// Entry clearance.
    Entries,
    /// Attack spheres.
    Attacks,
    /// Target spheres.
    Hurt,
    /// Route edges.
    Links,
    /// Desired velocity.
    Steering,
    /// Committed changes.
    Dirty,
}
/// Absolute metres, using the same frames, hit points and identities as gameplay.
pub enum GameplaySample<'a> {
    /// Posed box with local minimum and maximum.
    Solid(Frame, V, V),
    /// One edge of a world-space convex feature.
    Edge(V, V),
    /// Point and normal.
    Contact(V, V),
    /// Submitted cast.
    Sweep(&'a SpatialQuery),
    /// Posed socket.
    Socket(Frame),
    /// Bottom centre and capacity.
    Seat(Frame, V),
    /// Lifted entrance and capacity.
    Entry(Frame, V),
    /// Consecutive attack poses.
    Attack(CombatSphere),
    /// Consecutive hurt poses.
    Hurt(CombatSphere),
    /// Adjacent route points.
    Link(V, V),
    /// Position and velocity.
    Steering(V, V),
    /// Successful receipt, cell index and metres per block.
    Dirty(&'a (BlockCommand, RegionalRevision), usize, f64),
}
/// A single fixed boundary. Supply the same floating origin as the camera.
pub struct GameplayInspection<'a> {
    /// Empty disables all work.
    pub layers: &'a [DebugLayer],
    /// Exact stable IDs. None selects all.
    pub selection: Option<&'a [&'a str]>,
    /// Current committed cut.
    pub revision: &'a RegionalRevision,
    /// Absolute observer.
    pub observer: V,
    /// Absolute render origin.
    pub origin: V,
    /// Clip radius.
    pub distance: f64,
    /// Maximum records read.
    pub visits: usize,
    /// Maximum submitted lines.
    pub segments: usize,
}
/// Per-frame work and live vertex payload.
#[derive(Default, Debug, PartialEq, Eq)]
pub struct DebugStats {
    /// Records read.
    pub visits: usize,
    /// Visible line count.
    pub segments: usize,
    /// Submitted batches.
    pub draws: usize,
    /// Position and colour bytes.
    pub bytes: usize,
    /// A limit was reached.
    pub truncated: bool,
}
type Line<'a> = dyn FnMut(V, V) + 'a;
fn wire(at: impl Fn(V) -> V, line: &mut Line) {
    let points: [V; 8] = std::array::from_fn(|i| {
        at(V::AXES
            .into_iter()
            .enumerate()
            .map(|(k, a)| if i & (1 << k) == 0 { -a } else { a })
            .sum())
    });
    for (i, p) in points.iter().enumerate() {
        for axis in [1, 2, 4] {
            if i & axis != 0 {
                line(points[i ^ axis], *p)
            }
        }
    }
}
fn ball(center: V, r: f64, line: &mut Line) {
    for i in 0..3 {
        let at = |j: i32| {
            let (s, c) = (f64::from(j) * std::f64::consts::PI / 8.).sin_cos();
            center + r * (V::AXES[i] * c + V::AXES[(i + 1) % 3] * s)
        };
        for j in 0..16 {
            line(at(j), at(j + 1))
        }
    }
}
fn sweep(q: &SpatialQuery, line: &mut Line) {
    let a = V::from(q.origin);
    let b = a + match q.path {
        Path::Overlap => V::ZERO,
        Path::Ground { travel } => V::NEG_Y * travel,
        Path::Cast { direction, travel } => V::from(direction) * travel,
    };
    line(a, b);
    for p in [a, b] {
        match q.probe {
            Probe::Point => (),
            Probe::Box { half } => wire(|x| p + x * V::from(half), line),
            Probe::Capsule { axis, radius } => {
                for sign in [-1., 1.] {
                    ball(p + V::from(axis) * sign, radius, line)
                }
            }
        }
    }
}
impl GameplaySample<'_> {
    fn style(&self) -> (DebugLayer, u32) {
        use DebugLayer as L;
        match self {
            Self::Solid(..) | Self::Edge(..) => (L::Solids, 0x56ddef),
            Self::Contact(..) => (L::Contacts, 0xffca55),
            Self::Sweep(_) => (L::Sweeps, 0xffffff),
            Self::Socket(_) => (L::Sockets, 0xdf78ff),
            Self::Seat(..) => (L::Seats, 0x96ff61),
            Self::Entry(..) => (L::Entries, 0x57ffad),
            Self::Attack(_) => (L::Attacks, 0xff4433),
            Self::Hurt(_) => (L::Hurt, 0xff96bb),
            Self::Link(..) => (L::Links, 0x5894ff),
            Self::Steering(..) => (L::Steering, 0x16ffce),
            Self::Dirty(..) => (L::Dirty, 0xff811f),
        }
    }
    fn emit(self, revision: &RegionalRevision, line: &mut Line) {
        match self {
            Self::Solid(f, min, max) => {
                wire(|p| f.point(V::select(p.cmpgt(V::ZERO), max, min)), line)
            }
            Self::Contact(a, n) => line(a, a + n * 0.5),
            Self::Sweep(q) => sweep(q, line),
            Self::Socket(f) => {
                for axis in V::AXES {
                    line(f.pos.into(), f.point(axis * 0.25))
                }
            }
            Self::Seat(f, c) | Self::Entry(f, c) => wire(|p| f.point((p + V::Y) * c * 0.5), line),
            Self::Link(a, b) | Self::Edge(a, b) => line(a, b),
            Self::Steering(a, v) => line(a, a + v),
            Self::Dirty((command, cut), i, scale) => {
                if cut == revision
                    && let Some(edit) = command.changes.get(i)
                {
                    let cell = V::from(edit.cell.map(f64::from));
                    wire(|p| (cell + (p + V::ONE) * 0.5) * scale, line);
                }
            }
            Self::Attack(s) | Self::Hurt(s) => {
                let rotation =
                    |f: Frame| DQuat::from_mat3(&DMat3::from_cols_array_2d(&f.basis)).normalize();
                let (a, b) = (rotation(s.previous), rotation(s.current));
                let at = |t| {
                    V::from(s.previous.pos).lerp(s.current.pos.into(), t) + a.slerp(b, t) * s.offset
                };
                for i in 0..8 {
                    let t = f64::from(i) / 8.;
                    line(at(t), at(t + 0.125))
                }
                for t in [0., 1.] {
                    ball(at(t), s.radius, line)
                }
            }
        }
    }
}
/// Store in a client resource. Call update with None before leaving the scene.
#[derive(Resource, Default)]
pub struct GameplayDebug(Option<(Entity, Handle<Mesh>, Handle<StandardMaterial>)>);
impl GameplayDebug {
    /// Release assets immediately, even if the host already despawned the entity.
    pub fn dispose(&mut self, w: &mut World) {
        if let Some((e, mesh, material)) = self.0.take() {
            let _ = w.try_despawn(e);
            w.resource_mut::<Assets<Mesh>>().remove(mesh.id());
            w.resource_mut::<Assets<StandardMaterial>>()
                .remove(material.id());
        }
    }
    /// Read lazily at the fixed boundary. The disabled path never invokes read.
    pub fn update<'a, I: IntoIterator<Item = (&'a str, GameplaySample<'a>)>>(
        &mut self,
        w: &mut World,
        view: Option<&GameplayInspection>,
        read: impl FnOnce() -> I,
    ) -> DebugStats {
        let mut stats = DebugStats::default();
        let Some(v) = view.filter(|v| {
            !v.layers.is_empty()
                && v.distance.is_finite()
                && v.distance > 0.
                && v.visits > 0
                && v.segments > 0
        }) else {
            self.dispose(w);
            return stats;
        };
        let mut positions = Vec::new();
        let mut colors = Vec::new();
        for (id, s) in read().into_iter().take(v.visits) {
            stats.visits += 1;
            let (layer, rgb) = s.style();
            if !v.layers.contains(&layer) || v.selection.is_some_and(|ids| !ids.contains(&id)) {
                continue;
            }
            let color = Color::srgb_u8((rgb >> 16) as u8, (rgb >> 8) as u8, rgb as u8)
                .to_linear()
                .to_f32_array();
            s.emit(v.revision, &mut |a, b| {
                if stats.segments >= v.segments {
                    return;
                }
                let Some(d) = (b - a).try_normalize() else {
                    return;
                };
                let delta = v.observer - a;
                let along = delta.dot(d);
                let span2 = v.distance * v.distance - delta.cross(d).length_squared();
                if span2 <= 0. {
                    return;
                }
                let lo = (along - span2.sqrt()).max(0.);
                let hi = (along + span2.sqrt()).min(a.distance(b));
                if lo >= hi {
                    return;
                }
                for t in [lo, hi] {
                    positions.push((a + d * t - v.origin).as_vec3().to_array());
                    colors.push(color);
                }
                stats.segments += 1;
            });
            if stats.segments >= v.segments {
                break;
            }
        }
        stats.truncated = stats.visits == v.visits || stats.segments == v.segments;
        if positions.is_empty() {
            self.dispose(w);
            return stats;
        }
        stats.bytes = size_of_val(positions.as_slice()) + size_of_val(colors.as_slice());
        stats.draws = 1;
        let mut mesh = Mesh::new(PrimitiveTopology::LineList, default());
        mesh.insert_attribute(Mesh::ATTRIBUTE_POSITION, positions);
        mesh.insert_attribute(Mesh::ATTRIBUTE_COLOR, colors);
        if let Some((e, m, _)) = &self.0
            && w.get_entity(*e).is_ok()
            && let Some(mut old) = w.resource_mut::<Assets<Mesh>>().get_mut(m)
        {
            *old = mesh;
            return stats;
        }
        self.dispose(w);
        let m = w.resource_mut::<Assets<Mesh>>().add(mesh);
        let material = w
            .resource_mut::<Assets<StandardMaterial>>()
            .add(StandardMaterial {
                unlit: true,
                ..default()
            });
        let e = w
            .spawn((
                Mesh3d(m.clone()),
                MeshMaterial3d(material.clone()),
                NoFrustumCulling,
                NotShadowCaster,
            ))
            .id();
        self.0 = Some((e, m, material));
        stats
    }
}
