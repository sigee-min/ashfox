use super::*;
use bevy::math::DQuat;

// Sweep the occupant in the committed leaf frame. On each interval the chord
// error is at most max |p''| / 8. Bound cap rotation around the midpoint too.
/// Test the swept aperture against the supplied capsule.
pub fn interaction_blocked(
    w: &mut SpatialReader<'_>,
    leaf: &InteractionLeaf,
    delta: f64,
    b: &InteractionBody,
) -> bool {
    let turn = match leaf.motion {
        LeafMotion::Hinge => -delta.to_radians(),
        LeafMotion::Slide => 0.,
    };
    let count = (turn.abs() * 12.).ceil().max(1.);
    if count > 96. || !b.radius.is_finite() || b.radius <= 0. {
        return true;
    }
    let angle = turn.abs() / count;
    let extent = b.from.distance(leaf.pivot).max(b.to.distance(leaf.pivot));
    let margin = angle
        * ((angle * extent + 2. * b.from.distance(b.to) / count) / 8.
            + b.axis.cross(leaf.axis).length() / 2.);
    let mut start = b.from;
    for i in 1..=count as u32 {
        let t = f64::from(i) / count;
        let center = b.from.lerp(b.to, t);
        let (end, axis) = if turn == 0. {
            (center - leaf.axis * (delta * t), b.axis)
        } else {
            let rotate = |time| DQuat::from_axis_angle(leaf.axis, turn * time);
            (
                leaf.pivot + rotate(t) * (center - leaf.pivot),
                rotate((f64::from(i) - 0.5) / count) * b.axis,
            )
        };
        let chord = end - start;
        let travel = chord.length();
        let q = SpatialQuery {
            origin: start.into(),
            probe: Probe::Capsule {
                axis: axis.into(),
                radius: b.radius + margin,
            },
            path: if travel > 0. {
                Path::Cast {
                    direction: (chord / travel).into(),
                    travel,
                }
            } else {
                Path::Overlap
            },
            limit: 16,
            layers: Some(vec![Layer::Door]),
            exclude: None,
        };
        let answer = w.world.query(&q, w.scratch, w.allowance);
        if answer.status != "miss"
            && (answer.status != "hit"
                || answer.hits.iter().any(|h| {
                    h.entity.as_ref() == leaf.placement && h.frame.as_deref() == Some(&leaf.id)
                }))
        {
            return true;
        }
        start = end;
    }
    false
}
