//! Shared double-precision convex sweep and contact witnesses.
use alloc::vec::Vec;
use glam::{DMat3, DVec3 as V};

pub fn corners(lo: V, hi: V) -> [V; 8] {
    core::array::from_fn(|n| {
        V::new(
            if n & 1 == 1 { hi.x } else { lo.x },
            if n & 2 == 2 { hi.y } else { lo.y },
            if n & 4 == 4 { hi.z } else { lo.z },
        )
    })
}
#[derive(Clone, Copy)]
pub struct Cast {
    pub direction: V,
    pub travel: f64,
    pub radius: f64,
    pub offsets: [V; 8],
    pub count: usize,
    pub min: V,
    pub max: V,
}
#[derive(Clone, Copy)]
pub struct Vertex {
    p: V,
    point: V,
}
#[derive(Clone, Copy)]
pub struct Contact {
    pub distance: f64,
    pub normal: V,
    pub point: V,
    pub depth: f64,
}
fn better(best: &mut Option<Contact>, hit: Contact) {
    let rank = |h: Contact| {
        (
            h.distance,
            if h.distance == 0. { h.depth.abs() } else { 0. },
            h.normal.to_array(),
        )
    };
    if best.is_none_or(|b| rank(hit) < rank(b)) {
        *best = Some(hit)
    }
}

fn entry(off: V, vel: V, r: f64) -> Option<f64> {
    let speed = vel.length_squared();
    if speed == 0. {
        return None;
    }
    let closest = off.dot(vel) / speed;
    let gap = (off - vel * closest).length();
    if closest < 0. || gap > r {
        return None;
    }
    Some(closest - libm::sqrt((r - gap) * (r + gap) / speed))
}

fn rounded(a: Vertex, b: Vertex, cast: &Cast) -> Option<Contact> {
    let edge = b.p - a.p;
    let project = |v: V| {
        if edge == V::ZERO {
            0.
        } else {
            v.dot(edge) / edge.length_squared()
        }
    };
    let reject = |v: V| v - edge * project(v);
    let off = reject(a.p);
    let vel = reject(cast.direction);
    let r = cast.radius;
    let distance = if off.length() <= r {
        0.
    } else {
        entry(off, vel, r)?.max(0.)
    };
    if distance > cast.travel {
        return None;
    }
    let center = cast.direction * distance;
    let u = project(center - a.p);
    if !(0. ..=1.).contains(&u) {
        return None;
    }
    let p = a.p + edge * u;
    Some(Contact {
        distance,
        normal: (center - p).normalize_or(V::X),
        point: a.point + (b.point - a.point) * u,
        depth: p.length(),
    })
}

const EPS: f64 = 1e-12;
fn support(vertices: &[Vertex], a: V, cross: V) -> Option<V> {
    let n = cross.try_normalize()?;
    let (mut pos, mut neg) = (false, false);
    for v in vertices {
        let side = n.dot(v.p - a);
        pos |= side > EPS;
        neg |= side < -EPS;
        if pos && neg {
            return None;
        }
    }
    (pos != neg).then_some(if pos { -n } else { n })
}

// Exhaustive reference: supporting planes, edge cylinders, then vertex spheres.
// Preserve the solid witness while expanding by the moving segment or box.
pub fn hull(
    points: impl Iterator<Item = V>,
    cast: &Cast,
    vertices: &mut Vec<Vertex>,
) -> Option<Contact> {
    vertices.clear();
    vertices.extend(points.flat_map(|point| {
        cast.offsets[..cast.count]
            .iter()
            .map(move |&offset| Vertex {
                p: point + offset,
                point,
            })
    }));
    let (mut inside, mut inner, mut outer) = (true, None, None);
    for (i, &a) in vertices.iter().enumerate() {
        for (j, &b) in vertices.iter().enumerate().skip(i + 1) {
            for &c in &vertices[j + 1..] {
                let cross = (b.p - a.p).cross(c.p - a.p);
                let Some(normal) = support(vertices, a.p, cross) else {
                    continue;
                };
                let depth = normal.dot(a.p);
                inside &= depth >= 0.;
                let speed = -normal.dot(cast.direction);
                let gap = -depth - cast.radius;
                if gap > 0. && speed <= 0. {
                    return None;
                }
                let distance = if gap > 0. { gap / speed } else { 0. };
                if distance > cast.travel {
                    return None;
                }
                let center = cast.direction * distance;
                let delta = center + normal * (depth - normal.dot(center)) - a.p;
                let u = delta.cross(c.p - a.p).dot(cross) / cross.length_squared();
                let v = (b.p - a.p).cross(delta).dot(cross) / cross.length_squared();
                if u < -EPS || v < -EPS || u + v > 1. + EPS {
                    continue;
                }
                let point = a.point + (b.point - a.point) * u + (c.point - a.point) * v;
                better(
                    if depth >= 0. { &mut inner } else { &mut outer },
                    Contact {
                        distance,
                        normal,
                        point,
                        depth,
                    },
                );
            }
        }
    }
    if inside {
        return inner;
    }
    if cast.radius > 0. {
        for (i, &a) in vertices.iter().enumerate() {
            for &b in &vertices[i..] {
                if let Some(hit) = rounded(a, b, cast) {
                    better(&mut outer, hit)
                }
            }
        }
    }
    outer
}

impl Cast {
    pub fn prepare(start: V, direction: V, travel: f64, shape: V, radius: f64) -> Option<Self> {
        if !direction.is_finite()
            || !start.is_finite()
            || !travel.is_finite()
            || travel < 0.
            || (direction.length() - 1.).abs() > 1e-12
            || !radius.is_finite()
            || radius < 0.
            || !shape.is_finite()
        {
            return None;
        }
        let mut offsets = [V::ZERO; 8];
        let count = if shape == V::ZERO {
            1
        } else if radius > 0. {
            offsets[0] = shape;
            offsets[1] = -shape;
            2
        } else {
            if shape.min_element() <= 0. {
                return None;
            }
            offsets = corners(-shape, shape);
            8
        };
        let extent = shape.abs() + V::splat(radius);
        let end = start + direction * travel;
        let min = start.min(end) - extent;
        let max = start.max(end) + extent;
        (min.is_finite() && max.is_finite()).then_some(Self {
            direction,
            travel,
            radius,
            offsets,
            count,
            min,
            max,
        })
    }

    pub fn tiles(&self, side: f64) -> Option<(V, V)> {
        let lo = (self.min / side).ceil() - V::ONE;
        let hi = (self.max / side).floor();
        let size = hi - lo + V::ONE;
        if !side.is_finite()
            || side <= 0.
            || size.x * size.z > 4096.
            || [lo.x, lo.z, hi.x, hi.z]
                .iter()
                .any(|&v| !(f64::from(i32::MIN)..=f64::from(i32::MAX)).contains(&v))
        {
            return None;
        }
        Some((lo, hi))
    }
}

// A directed edge and the opposite vertex on each incident triangle.
// Grow the local hull once at insertion. Visible faces cancel their shared
// edges, leaving only the horizon to join to the new point.
pub type Edge = [usize; 4];
#[derive(Default)]
pub struct Topology {
    faces: Vec<[usize; 3]>,
    edges: Vec<(usize, usize, usize)>,
    hull: Vec<Edge>,
}
pub fn topology(points: &[V]) -> Vec<Edge> {
    let mut storage = Topology::default();
    storage.build(points);
    storage.hull
}
impl Topology {
    pub fn build(&mut self, points: &[V]) -> &[Edge] {
        let Self { faces, edges, hull } = self;
        faces.clear();
        edges.clear();
        hull.clear();
        if points.len() < 2 {
            return hull;
        }

        let a = points[0];
        let farthest = |score: &dyn Fn(V) -> f64| {
            (1..points.len())
                .max_by(|&i, &j| score(points[i] - a).total_cmp(&score(points[j] - a)))
                .unwrap()
        };
        let b = farthest(&V::length_squared);
        let ab = points[b] - a;
        let c = farthest(&|p| ab.cross(p).length_squared());
        let Some(normal) = ab.cross(points[c] - a).try_normalize() else {
            let end = (0..points.len())
                .min_by(|&i, &j| ab.dot(points[i]).total_cmp(&ab.dot(points[j])))
                .unwrap();
            hull.push([end, b, end, b]);
            return hull;
        };
        // Seed a volume before processing coplanar vertices. For a flat input,
        // discard the temporary apex and keep both sides of the base.
        let d = farthest(&|p| normal.dot(p).abs());
        let flat = normal.dot(points[d] - a).abs() <= EPS;
        let first = if flat { points.len() } else { d };
        let vertex = |i: usize| {
            if i == points.len() {
                a + normal
            } else {
                points[i]
            }
        };
        faces.extend([[0, b, c], [0, c, b]]);
        let sides = |[i, j, k]: [usize; 3]| [(i, j, k), (j, k, i), (k, i, j)];
        for index in core::iter::once(first).chain(0..points.len()) {
            let p = vertex(index);
            faces.retain(|&face| {
                let [u, v, w] = face.map(vertex);
                let n = (v - u).cross(w - u);
                if n.dot(p - u) <= EPS * n.length() {
                    return true;
                }
                for (i, j, _) in sides(face) {
                    if let Some(at) = edges.iter().position(|&(u, v, _)| u == j && v == i) {
                        edges.swap_remove(at);
                    } else {
                        edges.push((i, j, index));
                    }
                }
                false
            });
            edges.sort_unstable();
            faces.extend(edges.iter().map(|&(i, j, _)| [i, j, index]));
            edges.clear();
        }
        if flat {
            faces.retain(|f| !f.contains(&first));
            for i in 0..faces.len() {
                let [a, b, c] = faces[i];
                faces.push([a, c, b]);
            }
        }
        for (i, j, k) in faces.iter().copied().flat_map(sides) {
            if let Some(at) = edges.iter().position(|&(u, v, _)| u == j && v == i) {
                let (_, _, l) = edges.swap_remove(at);
                hull.push([i, j, k, l]);
            } else {
                edges.push((i, j, k));
            }
        }
        hull
    }
}

// Clip the centre line against the faces of the Minkowski sum. Besides
// the two sets of face normals, only silhouette edges can supply a plane
// when the solid is extruded along a box axis.
pub fn convex_box(
    points: &[V],
    edges: &[Edge],
    basis: DMat3,
    pos: V,
    cast: &Cast,
) -> Option<Contact> {
    let half = cast.offsets[0].abs();
    let point = |i: usize| pos + basis * points[i];
    let mut near = f64::NEG_INFINITY;
    let mut far = cast.travel;
    let mut inner = None;
    let mut normal = V::ZERO;
    let mut plane = |n: V, p: V| {
        let depth = n.dot(p) + n.abs().dot(half);
        let speed = n.dot(cast.direction);
        if depth >= 0. {
            better(
                &mut inner,
                Contact {
                    distance: 0.,
                    normal: n,
                    point: V::ZERO,
                    depth,
                },
            );
        } else if speed >= 0. {
            return None;
        }
        if speed < 0. {
            let t = depth / speed;
            if t > near || t == near && n.to_array() < normal.to_array() {
                near = t;
                normal = n;
            }
        } else if speed > 0. {
            far = far.min(depth / speed);
        }
        (near <= far).then_some(())
    };
    let (mut lo, mut hi) = (V::INFINITY, V::NEG_INFINITY);
    for &p in points {
        let p = pos + basis * p;
        lo = lo.min(p);
        hi = hi.max(p);
    }
    for axis in V::AXES {
        plane(-axis, lo)?;
        plane(axis, hi)?;
    }
    let winding = basis.determinant().signum();
    for &[i, j, k, l] in edges {
        let a = point(i);
        let edge = point(j) - a;
        let left = edge.cross(point(k) - a);
        let right = (point(l) - a).cross(edge);
        // Visit each outward triangle once, at its least index.
        if i < j
            && i < k
            && let Some(n) = left.try_normalize()
        {
            plane(n * winding, a)?;
        }
        if j < i
            && j < l
            && let Some(n) = right.try_normalize()
        {
            plane(n * winding, a)?;
        }
        for axis in V::AXES {
            let side = left.dot(axis);
            if side * right.dot(axis) < 0. {
                plane(edge.cross(axis).normalize() * side.signum(), a)?;
            } else if k == i
                && l == j
                && let Some(n) = edge.cross(axis).try_normalize()
            {
                plane(n, a)?;
                plane(-n, a)?;
            }
        }
    }
    let mut hit = if near > 0. {
        Contact {
            distance: near,
            normal,
            point: V::ZERO,
            depth: 0.,
        }
    } else {
        inner?
    };
    let center = cast.direction * hit.distance + hit.normal * hit.depth;
    // At contact either a solid edge intersects the box or the supporting
    // box feature lies entirely in a solid face. Recover a solid witness.
    hit.point = center
        - V::select(
            hit.normal.cmpeq(V::ZERO),
            V::ZERO,
            hit.normal.signum() * half,
        );
    for &[i, j, _, _] in edges {
        let a = point(i);
        let delta = point(j) - a;
        let gap = center - a;
        if let Some((start, end, _)) = slab(gap - half, gap + half, delta, 1., EPS) {
            hit.point = a + delta * ((start + end) * 0.5);
            break;
        }
    }
    Some(hit)
}

// Sweep the probe centre against the expanded solid, then return the witness
// on the original solid. All bounds here are relative to the query origin.
pub fn box_contact(min: V, max: V, cast: &Cast) -> Option<Contact> {
    let extent = cast.offsets[0].abs();
    let (lo, hi) = (min - extent, max + extent);
    let nearest = V::ZERO.clamp(lo, hi);
    let gap = nearest.length();
    let mut hit = if gap == 0. {
        let mut best = None;
        for i in 0..3 {
            for (face, sign) in [(lo[i], -1.), (hi[i], 1.)] {
                let axis = V::AXES[i];
                better(
                    &mut best,
                    Contact {
                        distance: 0.,
                        point: axis * face,
                        normal: axis * sign,
                        depth: face.abs(),
                    },
                );
            }
        }
        best?
    } else if gap <= cast.radius {
        Contact {
            distance: 0.,
            point: nearest,
            normal: -nearest / gap,
            depth: gap,
        }
    } else if cast.travel == 0. {
        return None;
    } else if cast.radius > 0. {
        rounded_box(lo, hi, cast)?
    } else {
        let (distance, _, normal) = slab(lo, hi, cast.direction, cast.travel, 0.)?;
        Contact {
            distance,
            normal,
            point: cast.direction * distance,
            depth: 0.,
        }
    };
    hit.point = hit.point.clamp(min, max);
    Some(hit)
}

fn slab(lo: V, hi: V, direction: V, mut far: f64, tolerance: f64) -> Option<(f64, f64, V)> {
    let mut distance = f64::NEG_INFINITY;
    let mut normal = V::ZERO;
    for i in 0..3 {
        let v = direction[i];
        if v == 0. {
            if lo[i] > tolerance || hi[i] < -tolerance {
                return None;
            }
            continue;
        }
        let (a, b) = (lo[i] / v, hi[i] / v);
        let entry = a.min(b);
        far = far.min(a.max(b));
        let n = V::AXES[i] * -v.signum();
        if entry > distance || entry == distance && n.to_array() < normal.to_array() {
            distance = entry;
            normal = n;
        }
    }
    let start = distance.max(0.);
    (start <= far + tolerance).then_some((start, far, normal))
}

// Between slab crossings the clamped axes are constant, so squared
// distance to the expanded box is a single quadratic on each interval.
fn rounded_box(lo: V, hi: V, cast: &Cast) -> Option<Contact> {
    let mut cuts = [0.; 8];
    let mut count = 1;
    let dir = cast.direction;
    for i in 0..3 {
        if dir[i] != 0. {
            for t in [lo[i] / dir[i], hi[i] / dir[i]] {
                if t > 0. && t < cast.travel {
                    cuts[count] = t;
                    count += 1;
                }
            }
        }
    }
    cuts[count] = cast.travel;
    cuts[..=count].sort_unstable_by(f64::total_cmp);
    for &[a, b] in cuts[..=count].array_windows() {
        let mid = dir * (a + (b - a) * 0.5);
        let bound = mid.clamp(lo, hi);
        let outside = mid.cmpne(bound);
        let Some(t) = entry(
            V::select(outside, bound, V::ZERO),
            V::select(outside, dir, V::ZERO),
            cast.radius,
        ) else {
            continue;
        };
        if t < 0. || t < a - EPS || t > b + EPS {
            continue;
        }
        let distance = t.clamp(a, b);
        let center = dir * distance;
        let point = center.clamp(lo, hi);
        return Some(Contact {
            distance,
            point,
            normal: (center - point).normalize(),
            depth: 0.,
        });
    }
    None
}
