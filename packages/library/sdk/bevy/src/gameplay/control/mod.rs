//! Stateless casts against the current collision snapshot.
use super::SpatialReader;
use crate::foundation::regional::spatial::{Hit, Path, Probe, SpatialQuery, Surface};
use bevy::math::DVec3 as V;
use std::sync::Arc;
type Contact = Hit<Arc<str>, Arc<Surface>>;
type Checked<T> = Result<T, &'static str>;
const EPS: f64 = 1e-9;
/// Borrow the hits of a complete spatial query.
pub fn query<'a>(reader: &'a mut SpatialReader<'_>, q: &SpatialQuery) -> Checked<&'a [Contact]> {
    let answer = reader.world.query(q, reader.scratch, reader.allowance);
    match answer.status {
        "hit" | "miss" => Ok(answer.hits),
        status => Err(status),
    }
}
/// Return the closest opposing capsule contact with stable ties.
pub fn cast(
    q: &mut SpatialQuery,
    world: &mut SpatialReader<'_>,
    start: V,
    dir: V,
    travel: f64,
) -> Checked<Option<Contact>> {
    q.origin = start.into();
    q.path = Path::Cast {
        direction: dir.into(),
        travel,
    };
    // Resolve coplanar contacts in ordinal feature order across f64 solvers.
    let mut best: Option<&Contact> = None;
    let mut end = f64::INFINITY;
    for h in query(world, q)? {
        if h.distance > end {
            break;
        }
        if !matches!(q.probe, Probe::Point) && h.normal.dot(dir) >= -EPS / travel.max(1.) {
            continue;
        }
        if best.is_none() {
            end = h.distance + 1e-12;
        }
        if best.is_none_or(|b| h.id.encode_utf16().cmp(b.id.encode_utf16()).is_lt()) {
            best = Some(h)
        }
    }
    Ok(best.cloned())
}
