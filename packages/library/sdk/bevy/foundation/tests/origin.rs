//! Headless public-API regression tests for floating-origin atomic rejection.

use ashfox_bevy_foundation::origin::{OriginRejectionEvent as Rj, OriginShiftEvent as Sh};
use ashfox_bevy_foundation::*;
use bevy::ecs::{hierarchy::ChildOf, observer::On, resource::Resource, system::ResMut};
use bevy::{MinimalPlugins, app::App, math::*, transform::components::Transform};

#[derive(Resource)]
struct Log<T>(Vec<T>);

#[test]
fn rejects_overflow_and_non_finite_without_partial_commit() {
    let mut a = App::new();
    a.add_plugins((MinimalPlugins, AshfoxOriginPlugin))
        .insert_resource(Log::<Sh>(vec![]))
        .insert_resource(Log::<Rj>(vec![]))
        .add_observer(|e: On<Sh>, mut l: ResMut<Log<Sh>>| l.0.push(*e.event()))
        .add_observer(|e: On<Rj>, mut l: ResMut<Log<Rj>>| l.0.push(e.event().clone()));
    let (cs, z, ch_p) = (DEFAULT_CELL_SIZE_M, DVec3::ZERO, Vec3::new(1.0, 2.0, 3.0));
    let h0 = InterpolationHistory {
        prev_translation: DVec3::X * 10.0,
        curr_translation: DVec3::X * 12.0,
    };
    let (max_c, max_l) = (GridCell(IVec3::MAX), CellLocalOffset(DVec3::splat(cs)));
    let w = a.world_mut();
    let obs = w.spawn((FloatingOriginObserver, max_c, max_l)).id();
    let s0 = (FloatingOriginRoot, GridCell(IVec3::X), h0);
    let s1 = (
        CellLocalOffset(DVec3::X * 5.0),
        Transform::from_xyz(1029.0, 0.0, 0.0),
    );
    let sib = w.spawn((s0, s1)).id();
    let ch = w
        .spawn((Transform::from_translation(ch_p), ChildOf(sib)))
        .id();
    let an = |x: &App| *x.world().resource::<OriginAnchor>();
    let sh = |x: &App| x.world().resource::<Log<Sh>>().0.len();
    let rj = |x: &App| x.world().resource::<Log<Rj>>().0.last().cloned();
    let tf = |x: &App, e| x.world().get::<Transform>(e).unwrap().translation;
    let hi = |x: &App, e| *x.world().get::<InterpolationHistory>(e).unwrap();
    let gc = |x: &App, e| x.world().get::<GridCell>(e).unwrap().0;
    let gl = |x: &App, e| x.world().get::<CellLocalOffset>(e).unwrap().0;
    let set = |x: &mut App, e, c, l| {
        *x.world_mut().get_mut::<GridCell>(e).unwrap() = GridCell(c);
        x.world_mut().get_mut::<CellLocalOffset>(e).unwrap().0 = l;
    };

    a.update(); // Overflow observer leaves anchor, sibling, and history uncommitted.
    assert_eq!((an(&a), sh(&a)), (OriginAnchor::default(), 0));
    assert!(
        matches!(rj(&a), Some(Rj { entity: Some(e), error: OriginError::CellOverflow { .. } }) if e == obs)
    );
    assert_eq!((gc(&a, obs), gl(&a, obs)), (IVec3::MAX, DVec3::splat(cs)));
    assert_eq!((tf(&a, sib), hi(&a, sib)), (Vec3::X * 1029.0, h0));

    set(&mut a, obs, IVec3::X, z); // Correction yields exactly one valid shift.
    a.update();
    let ok = OriginAnchor {
        cell: GridCell(IVec3::X),
        shift_count: 1,
    };
    assert_eq!((an(&a), sh(&a)), (ok, 1));
    assert_eq!((tf(&a, sib), tf(&a, ch)), (Vec3::X * 5.0, ch_p));
    assert_eq!(hi(&a, sib).prev_translation, DVec3::X * -1014.0);
    assert_eq!(hi(&a, sib).curr_translation, DVec3::X * -1012.0);

    a.world_mut().resource_mut::<Log<Rj>>().0.clear(); // Sibling overflow rejects atomically.
    set(&mut a, obs, IVec3::new(2, 0, 0), z);
    set(&mut a, sib, IVec3::MAX, DVec3::splat(cs));
    a.update();
    assert_eq!((an(&a), sh(&a), tf(&a, sib)), (ok, 1, Vec3::X * 5.0));
    assert!(
        matches!(rj(&a), Some(Rj { entity: Some(e), error: OriginError::CellOverflow { .. } }) if e == sib)
    );

    let inf = relative_f32(GridCell(IVec3::X), z, GridCell::default(), z, 1e39);
    assert!(matches!(inf, Err(OriginError::NonFinite(_))));
    for (size, bad) in [(1e39, false), (f64::NAN, true)] {
        a.world_mut().resource_mut::<Log<Rj>>().0.clear();
        a.world_mut()
            .resource_mut::<AshfoxOriginConfig>()
            .cell_size_m = size;
        a.update();
        assert_eq!((an(&a), sh(&a)), (ok, 1));
        assert!(match rj(&a) {
            Some(Rj {
                entity: None,
                error: OriginError::InvalidCellSize(_),
            }) => bad,
            Some(Rj {
                entity: Some(e),
                error: OriginError::NonFinite(_),
            }) => !bad && e == obs,
            _ => false,
        });
    }
}
