//! 100 km+ floating-origin rebasing built on [`GridCell`] and wide/`f64` math.
//!
//! Canonical entity position is `(GridCell, CellLocalOffset)` with bounded origin-relative
//! [`Transform`] derived via checked `i128` cell deltas and `f64` offsets before casting to `f32`.
//! No accumulating float world coordinates are stored.

use crate::{AshfoxSet, configure_ashfox_sets};
use bevy::app::{App, Plugin, Update};
use bevy::ecs::component::Component;
use bevy::ecs::entity::Entity;
use bevy::ecs::event::Event;
use bevy::ecs::hierarchy::ChildOf;
use bevy::ecs::query::{With, Without};
use bevy::ecs::resource::Resource;
use bevy::ecs::schedule::IntoScheduleConfigs;
use bevy::ecs::system::{Commands, Query, Res, ResMut};
use bevy::math::{DVec3, IVec3, Vec3};
use bevy::transform::components::Transform;
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Default cell edge length in meters (`2^10`, keeping local coords strictly in `[-512, 512)`).
pub const DEFAULT_CELL_SIZE_M: f64 = 1024.0;

/// Error returned on invalid floating-origin configuration or arithmetic overflow.
#[derive(Debug, Error, Clone, PartialEq)]
pub enum OriginError {
    /// Cell size must be finite and strictly positive.
    #[error("cell_size_m must be finite and > 0, got {0}")]
    InvalidCellSize(f64),
    /// Input coordinate contained NaN or infinity.
    #[error("non-finite coordinate encountered: {0}")]
    NonFinite(DVec3),
    /// Integer cell index exceeded `i32` bounds.
    #[error("grid cell overflow on axis {axis}: {value}")]
    CellOverflow {
        /// Axis name (`x`, `y`, or `z`).
        axis: &'static str,
        /// Out-of-range wide cell coordinate.
        value: i128,
    },
}

/// Configuration resource for [`AshfoxOriginPlugin`].
#[derive(Resource, Clone, Copy, Debug, PartialEq)]
pub struct AshfoxOriginConfig {
    /// Edge length of one [`GridCell`] in meters.
    pub cell_size_m: f64,
}

impl Default for AshfoxOriginConfig {
    fn default() -> Self {
        Self {
            cell_size_m: DEFAULT_CELL_SIZE_M,
        }
    }
}

impl AshfoxOriginConfig {
    /// Validates and constructs a new origin config.
    pub fn new(cell_size_m: f64) -> Result<Self, OriginError> {
        validate_cell_size(cell_size_m)?;
        Ok(Self { cell_size_m })
    }
}

/// Canonical integer grid cell coordinate (`Transform` is required for spatial roots).
#[derive(Component, Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[require(Transform)]
pub struct GridCell(pub IVec3);

/// Double-precision offset inside an entity's own [`GridCell`], kept in `[-cell_size/2, cell_size/2)`.
///
/// Storing cell-local offsets in `f64` ensures rebasing never accumulates `f32` subtraction drift.
#[derive(Component, Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[require(GridCell, Transform)]
pub struct CellLocalOffset(pub DVec3);

/// Origin-relative translation history preserved across floating-origin shifts.
///
/// Stored in `f64` so subtracting large teleport deltas never destroys sub-meter velocity deltas.
#[derive(Component, Clone, Copy, Debug, Default, PartialEq)]
#[require(Transform)]
pub struct InterpolationHistory {
    /// Previous tick's origin-relative translation in meters.
    pub prev_translation: DVec3,
    /// Current tick's origin-relative translation in meters.
    pub curr_translation: DVec3,
}

/// Marks a top-level world root that rebases atomically when [`OriginAnchor`] shifts.
///
/// Entities with [`ChildOf`] are intentionally excluded from direct shifting so their
/// parent-local offsets remain unchanged.
#[derive(Component, Clone, Copy, Debug, Default)]
#[require(GridCell, Transform, CellLocalOffset)]
pub struct FloatingOriginRoot;

/// Marks the active observer/camera root whose [`GridCell`] drives origin rebasing.
///
/// Requires [`FloatingOriginRoot`] so observer and roots always rebase together.
#[derive(Component, Clone, Copy, Debug, Default)]
#[require(FloatingOriginRoot)]
pub struct FloatingOriginObserver;

/// Active floating-origin anchor cell and cumulative shift count.
#[derive(Resource, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct OriginAnchor {
    /// Current origin grid cell.
    pub cell: GridCell,
    /// Number of non-zero origin shifts applied so far.
    pub shift_count: u64,
}

/// Observer [`Event`] emitted on every non-zero floating-origin shift for host physics sync.
#[derive(Event, Clone, Copy, Debug, PartialEq)]
pub struct OriginShiftEvent {
    /// Anchor cell before the shift.
    pub previous_cell: GridCell,
    /// Anchor cell after the shift.
    pub new_cell: GridCell,
    /// Wide integer cell delta (`new_cell - previous_cell`) avoiding `i32` teleport overflow.
    pub delta_cells: [i128; 3],
    /// Exact double-precision shift in meters applied to origin-relative coordinates.
    pub delta_meters: DVec3,
    /// Single-precision shift in meters (`delta_meters.as_vec3()`) for host physics.
    pub delta_local: Vec3,
    /// Monotonic shift sequence index.
    pub shift_index: u64,
}

/// Observer [`Event`] emitted when floating-origin validation or rebasing is rejected.
#[derive(Event, Clone, Debug, PartialEq)]
pub struct OriginRejectionEvent {
    /// Entity whose coordinate or history failed validation, if attributable.
    pub entity: Option<Entity>,
    /// Typed validation or arithmetic failure reason.
    pub error: OriginError,
}

fn validate_cell_size(cell_size_m: f64) -> Result<(), OriginError> {
    if !cell_size_m.is_finite() || cell_size_m <= 0.0 {
        return Err(OriginError::InvalidCellSize(cell_size_m));
    }
    Ok(())
}

/// Maximum `f32` rounding error (half-ULP) for a coordinate bounded within `[-cell_size/2, cell_size/2)`.
///
/// For `cell_size_m = 1024.0`, half-span is `512.0 = 2^9`, giving `0.5 * 2^(9 - 23) = 2^-15 ≈ 3.05e-5 m`.
pub fn local_quantization_bound(cell_size_m: f64) -> f64 {
    let half = (cell_size_m.abs() * 0.5).max(f64::MIN_POSITIVE);
    let exp = half.log2().ceil() as i32;
    2_f64.powi(exp - 24)
}

fn normalize_axis(
    cell: i32,
    local: f64,
    cell_size_m: f64,
    axis: &'static str,
) -> Result<(i32, f64), OriginError> {
    let half = cell_size_m * 0.5;
    // Symmetric centered floor maps [-half, +half) identically across zero and negative crossings.
    // Dividing first avoids overflowing `local + half` for large finite cell sizes.
    let raw_delta = (local / cell_size_m + 0.5).floor();
    if !raw_delta.is_finite() || raw_delta < i64::MIN as f64 || raw_delta >= i64::MAX as f64 {
        return Err(OriginError::CellOverflow {
            axis,
            value: i128::from(cell),
        });
    }
    let delta = raw_delta as i128;
    let next_wide = i128::from(cell)
        .checked_add(delta)
        .ok_or(OriginError::CellOverflow {
            axis,
            value: i128::from(cell),
        })?;
    let next_cell = i32::try_from(next_wide).map_err(|_| OriginError::CellOverflow {
        axis,
        value: next_wide,
    })?;
    let mut rem = local - (delta as f64) * cell_size_m;
    if !rem.is_finite() {
        return Err(OriginError::NonFinite(DVec3::splat(rem)));
    }
    // Guard against rounding right onto +half from extreme negative values.
    if rem >= half {
        let bumped = i128::from(next_cell) + 1;
        let bumped_i32 = i32::try_from(bumped).map_err(|_| OriginError::CellOverflow {
            axis,
            value: bumped,
        })?;
        rem -= cell_size_m;
        if !rem.is_finite() {
            return Err(OriginError::NonFinite(DVec3::splat(rem)));
        }
        return Ok((bumped_i32, rem));
    }
    if rem < -half {
        let bumped = i128::from(next_cell) - 1;
        let bumped_i32 = i32::try_from(bumped).map_err(|_| OriginError::CellOverflow {
            axis,
            value: bumped,
        })?;
        rem += cell_size_m;
        if !rem.is_finite() {
            return Err(OriginError::NonFinite(DVec3::splat(rem)));
        }
        return Ok((bumped_i32, rem));
    }
    Ok((next_cell, rem))
}

/// Normalizes `(cell, local)` so every local component lies strictly in `[-cell_size/2, cell_size/2)`.
///
/// Uses checked `i128` cell math and handles negative crossings symmetrically.
pub fn normalize_cell_local(
    cell: GridCell,
    local: DVec3,
    cell_size_m: f64,
) -> Result<(GridCell, DVec3), OriginError> {
    validate_cell_size(cell_size_m)?;
    if !local.is_finite() {
        return Err(OriginError::NonFinite(local));
    }
    let (cx, lx) = normalize_axis(cell.0.x, local.x, cell_size_m, "x")?;
    let (cy, ly) = normalize_axis(cell.0.y, local.y, cell_size_m, "y")?;
    let (cz, lz) = normalize_axis(cell.0.z, local.z, cell_size_m, "z")?;
    Ok((GridCell(IVec3::new(cx, cy, cz)), DVec3::new(lx, ly, lz)))
}

/// Converts `(cell, local)` to an absolute `f64` oracle coordinate (for verification/queries only).
pub fn to_world_f64(cell: GridCell, local: DVec3, cell_size_m: f64) -> Result<DVec3, OriginError> {
    validate_cell_size(cell_size_m)?;
    if !local.is_finite() {
        return Err(OriginError::NonFinite(local));
    }
    let world = DVec3::new(
        (cell.0.x as f64) * cell_size_m + local.x,
        (cell.0.y as f64) * cell_size_m + local.y,
        (cell.0.z as f64) * cell_size_m + local.z,
    );
    if !world.is_finite() {
        return Err(OriginError::NonFinite(world));
    }
    Ok(world)
}

/// Computes `(target - reference)` using checked `i128` cell deltas and `f64` local offsets
/// before casting the relative delta to `f32`.
pub fn relative_f32(
    target_cell: GridCell,
    target_local: DVec3,
    ref_cell: GridCell,
    ref_local: DVec3,
    cell_size_m: f64,
) -> Result<Vec3, OriginError> {
    validate_cell_size(cell_size_m)?;
    if !target_local.is_finite() {
        return Err(OriginError::NonFinite(target_local));
    }
    if !ref_local.is_finite() {
        return Err(OriginError::NonFinite(ref_local));
    }
    let cell_m = DVec3::new(
        (i128::from(target_cell.0.x) - i128::from(ref_cell.0.x)) as f64 * cell_size_m,
        (i128::from(target_cell.0.y) - i128::from(ref_cell.0.y)) as f64 * cell_size_m,
        (i128::from(target_cell.0.z) - i128::from(ref_cell.0.z)) as f64 * cell_size_m,
    );
    let local_m = target_local - ref_local;
    let delta = cell_m + local_m;
    if !cell_m.is_finite() || !local_m.is_finite() || !delta.is_finite() {
        return Err(OriginError::NonFinite(delta));
    }
    let narrowed = delta.as_vec3();
    if !narrowed.is_finite() {
        return Err(OriginError::NonFinite(delta));
    }
    Ok(narrowed)
}

type RootComponents = (
    Entity,
    &'static mut GridCell,
    &'static mut CellLocalOffset,
    &'static mut Transform,
    Option<&'static mut InterpolationHistory>,
);

type ObserverQuery<'w, 's> = Query<
    'w,
    's,
    RootComponents,
    (
        With<FloatingOriginObserver>,
        With<FloatingOriginRoot>,
        Without<ChildOf>,
    ),
>;

type NonObserverRootQuery<'w, 's> = Query<
    'w,
    's,
    RootComponents,
    (
        With<FloatingOriginRoot>,
        Without<ChildOf>,
        Without<FloatingOriginObserver>,
    ),
>;

struct PlannedRoot {
    cell: GridCell,
    local: DVec3,
    translation: Vec3,
    history: Option<InterpolationHistory>,
}

fn finish_root_plan(
    norm_cell: GridCell,
    norm_local: DVec3,
    history: Option<InterpolationHistory>,
    next_origin_cell: GridCell,
    delta_meters: DVec3,
    shifted: bool,
    cell_size: f64,
) -> Result<PlannedRoot, OriginError> {
    let translation = relative_f32(
        norm_cell,
        norm_local,
        next_origin_cell,
        DVec3::ZERO,
        cell_size,
    )?;
    let next_history = if shifted {
        history
            .map(|h| {
                let prev_translation = h.prev_translation - delta_meters;
                let curr_translation = h.curr_translation - delta_meters;
                if !prev_translation.is_finite() {
                    return Err(OriginError::NonFinite(prev_translation));
                }
                if !curr_translation.is_finite() {
                    return Err(OriginError::NonFinite(curr_translation));
                }
                Ok(InterpolationHistory {
                    prev_translation,
                    curr_translation,
                })
            })
            .transpose()?
    } else {
        None
    };
    Ok(PlannedRoot {
        cell: norm_cell,
        local: norm_local,
        translation,
        history: next_history,
    })
}

fn plan_root_update(
    cell: GridCell,
    local: DVec3,
    history: Option<InterpolationHistory>,
    next_origin_cell: GridCell,
    delta_meters: DVec3,
    shifted: bool,
    cell_size: f64,
) -> Result<PlannedRoot, OriginError> {
    let (norm_cell, norm_local) = normalize_cell_local(cell, local, cell_size)?;
    finish_root_plan(
        norm_cell,
        norm_local,
        history,
        next_origin_cell,
        delta_meters,
        shifted,
        cell_size,
    )
}

fn apply_root_update(
    cell: &mut GridCell,
    local: &mut CellLocalOffset,
    transform: &mut Transform,
    history: Option<&mut InterpolationHistory>,
    plan: PlannedRoot,
) {
    *cell = plan.cell;
    local.0 = plan.local;
    transform.translation = plan.translation;
    if let (Some(dst), Some(src)) = (history, plan.history) {
        *dst = src;
    }
}

fn reject(commands: &mut Commands, entity: Option<Entity>, error: OriginError) {
    commands.trigger(OriginRejectionEvent { entity, error });
}

fn origin_shift_system(
    config: Res<AshfoxOriginConfig>,
    mut anchor: ResMut<OriginAnchor>,
    mut observers: ObserverQuery<'_, '_>,
    mut roots: NonObserverRootQuery<'_, '_>,
    mut commands: Commands,
) {
    let cell_size = config.cell_size_m;
    if let Err(error) = validate_cell_size(cell_size) {
        reject(&mut commands, None, error);
        return;
    }

    let mut obs_iter = observers.iter();
    let Some((obs_entity, obs_cell, obs_local, _, obs_history)) = obs_iter.next() else {
        return;
    };
    if obs_iter.next().is_some() {
        return;
    }
    let (obs_cell, obs_local, obs_history) = (*obs_cell, obs_local.0, obs_history.copied());
    let (next_origin_cell, norm_obs_local) =
        match normalize_cell_local(obs_cell, obs_local, cell_size) {
            Ok(norm) => norm,
            Err(error) => {
                reject(&mut commands, Some(obs_entity), error);
                return;
            }
        };

    let prev_origin = anchor.cell;
    let delta_cells = [
        i128::from(next_origin_cell.0.x) - i128::from(prev_origin.0.x),
        i128::from(next_origin_cell.0.y) - i128::from(prev_origin.0.y),
        i128::from(next_origin_cell.0.z) - i128::from(prev_origin.0.z),
    ];
    let delta_meters = DVec3::new(
        delta_cells[0] as f64 * cell_size,
        delta_cells[1] as f64 * cell_size,
        delta_cells[2] as f64 * cell_size,
    );
    let delta_local = delta_meters.as_vec3();
    if !delta_meters.is_finite() || !delta_local.is_finite() {
        reject(
            &mut commands,
            Some(obs_entity),
            OriginError::NonFinite(delta_meters),
        );
        return;
    }
    let shifted = delta_cells != [0, 0, 0];

    let obs_plan = match finish_root_plan(
        next_origin_cell,
        norm_obs_local,
        obs_history,
        next_origin_cell,
        delta_meters,
        shifted,
        cell_size,
    ) {
        Ok(plan) => plan,
        Err(error) => {
            reject(&mut commands, Some(obs_entity), error);
            return;
        }
    };

    for (entity, cell, local, _, history) in roots.iter() {
        if let Err(error) = plan_root_update(
            *cell,
            local.0,
            history.copied(),
            next_origin_cell,
            delta_meters,
            shifted,
            cell_size,
        ) {
            reject(&mut commands, Some(entity), error);
            return;
        }
    }

    if shifted {
        anchor.cell = next_origin_cell;
        anchor.shift_count = anchor.shift_count.wrapping_add(1);
    }

    let (_, mut cell, mut local, mut transform, mut history) = observers
        .get_mut(obs_entity)
        .expect("validated observer cannot vanish during commit");
    apply_root_update(
        &mut cell,
        &mut local,
        &mut transform,
        history.as_deref_mut(),
        obs_plan,
    );
    for (_, mut cell, mut local, mut transform, mut history) in roots.iter_mut() {
        let plan = plan_root_update(
            *cell,
            local.0,
            history.as_deref().copied(),
            next_origin_cell,
            delta_meters,
            shifted,
            cell_size,
        )
        .expect("validated root update cannot fail during commit");
        apply_root_update(
            &mut cell,
            &mut local,
            &mut transform,
            history.as_deref_mut(),
            plan,
        );
    }

    if shifted {
        commands.trigger(OriginShiftEvent {
            previous_cell: prev_origin,
            new_cell: next_origin_cell,
            delta_cells,
            delta_meters,
            delta_local,
            shift_index: anchor.shift_count,
        });
    }
}

/// Plugin installing canonical [`GridCell`] floating-origin rebasing in [`AshfoxSet::OriginShift`].
///
/// Works headlessly with `MinimalPlugins` and requires no renderer or windowing crates.
#[derive(Default)]
pub struct AshfoxOriginPlugin;

impl Plugin for AshfoxOriginPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<AshfoxOriginConfig>()
            .init_resource::<OriginAnchor>();
        configure_ashfox_sets(app);
        app.add_systems(Update, origin_shift_system.in_set(AshfoxSet::OriginShift));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy::MinimalPlugins;
    use bevy::ecs::observer::On;

    #[derive(Resource)]
    struct Log<T>(Vec<T>);

    #[test]
    fn rejects_overflow_and_non_finite_without_partial_commit() {
        type Sh = OriginShiftEvent;
        type Rj = OriginRejectionEvent;
        let mut a = App::new();
        a.add_plugins((MinimalPlugins, AshfoxOriginPlugin))
            .insert_resource(Log::<Sh>(vec![]))
            .insert_resource(Log::<Rj>(vec![]))
            .add_observer(|e: On<Sh>, mut l: ResMut<Log<Sh>>| l.0.push(*e.event()))
            .add_observer(|e: On<Rj>, mut l: ResMut<Log<Rj>>| l.0.push(e.event().clone()));
        let cs = DEFAULT_CELL_SIZE_M;
        let h0 = InterpolationHistory {
            prev_translation: DVec3::new(10.0, 0.0, 0.0),
            curr_translation: DVec3::new(12.0, 0.0, 0.0),
        };
        let obs = a
            .world_mut()
            .spawn((
                FloatingOriginObserver,
                GridCell(IVec3::MAX),
                CellLocalOffset(DVec3::splat(cs)),
            ))
            .id();
        let sib = a
            .world_mut()
            .spawn((
                FloatingOriginRoot,
                GridCell(IVec3::X),
                CellLocalOffset(DVec3::new(5.0, 0.0, 0.0)),
                Transform::from_xyz(1029.0, 0.0, 0.0),
                h0,
            ))
            .id();
        let child = a
            .world_mut()
            .spawn((Transform::from_xyz(1.0, 2.0, 3.0), ChildOf(sib)))
            .id();
        let an = |x: &App| *x.world().resource::<OriginAnchor>();
        let sh = |x: &App| x.world().resource::<Log<Sh>>().0.len();
        let rj = |x: &App| x.world().resource::<Log<Rj>>().0.last().cloned();
        let tf = |x: &App, e| x.world().get::<Transform>(e).unwrap().translation;
        let gc = |x: &App, e| x.world().get::<GridCell>(e).unwrap().0;
        let gl = |x: &App, e| x.world().get::<CellLocalOffset>(e).unwrap().0;
        let hi = |x: &App, e| *x.world().get::<InterpolationHistory>(e).unwrap();
        let set = |x: &mut App, e, c, l| {
            *x.world_mut().get_mut::<GridCell>(e).unwrap() = GridCell(c);
            x.world_mut().get_mut::<CellLocalOffset>(e).unwrap().0 = l;
        };

        a.update();
        assert_eq!((an(&a), sh(&a)), (OriginAnchor::default(), 0));
        assert!(
            matches!(rj(&a), Some(Rj { entity: Some(e), error: OriginError::CellOverflow { .. } }) if e == obs)
        );
        assert_eq!((gc(&a, obs), gl(&a, obs)), (IVec3::MAX, DVec3::splat(cs)));
        assert_eq!(
            (tf(&a, sib), hi(&a, sib)),
            (Vec3::new(1029.0, 0.0, 0.0), h0)
        );

        set(&mut a, obs, IVec3::X, DVec3::ZERO);
        a.update();
        let ok = OriginAnchor {
            cell: GridCell(IVec3::X),
            shift_count: 1,
        };
        assert_eq!((an(&a), sh(&a)), (ok, 1));
        assert_eq!(
            (tf(&a, sib), tf(&a, child)),
            (Vec3::new(5.0, 0.0, 0.0), Vec3::new(1.0, 2.0, 3.0))
        );
        assert_eq!(hi(&a, sib).curr_translation, DVec3::new(-1012.0, 0.0, 0.0));

        a.world_mut().resource_mut::<Log<Rj>>().0.clear();
        set(&mut a, obs, IVec3::new(2, 0, 0), DVec3::ZERO);
        set(&mut a, sib, IVec3::MAX, DVec3::splat(cs));
        a.update();
        assert_eq!((an(&a), sh(&a)), (ok, 1));
        assert!(
            matches!(rj(&a), Some(Rj { entity: Some(e), error: OriginError::CellOverflow { .. } }) if e == sib)
        );

        let inf = relative_f32(
            GridCell(IVec3::X),
            DVec3::ZERO,
            GridCell::default(),
            DVec3::ZERO,
            1e39,
        );
        assert!(matches!(inf, Err(OriginError::NonFinite(_))));
        for (size, bad) in [(1e39, false), (f64::NAN, true)] {
            a.world_mut().resource_mut::<Log<Rj>>().0.clear();
            a.world_mut()
                .resource_mut::<AshfoxOriginConfig>()
                .cell_size_m = size;
            a.update();
            assert_eq!((an(&a), sh(&a)), (ok, 1));
            assert!(if bad {
                matches!(
                    rj(&a),
                    Some(Rj {
                        entity: None,
                        error: OriginError::InvalidCellSize(_)
                    })
                )
            } else {
                matches!(rj(&a), Some(Rj { entity: Some(e), error: OriginError::NonFinite(_) }) if e == obs)
            });
        }
    }
}
