//! 100 km+ floating-origin rebasing built on [`GridCell`] and wide/`f64` math.
//!
//! Canonical entity position is `(GridCell, CellLocalOffset)` with bounded origin-relative
//! [`Transform`] derived via checked `i128` cell deltas and `f64` offsets before casting to `f32`.
//! No accumulating float world coordinates are stored.

use crate::{AshfoxSet, configure_ashfox_sets};
use bevy::app::{App, Plugin, Update};
use bevy::ecs::component::Component;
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
    let raw_delta = ((local + half) / cell_size_m).floor();
    if !raw_delta.is_finite() || raw_delta < (i128::from(i32::MIN) - i128::from(cell)) as f64 {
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
    // Guard against rounding right onto +half from extreme negative values.
    if rem >= half {
        let bumped = i128::from(next_cell) + 1;
        let bumped_i32 = i32::try_from(bumped).map_err(|_| OriginError::CellOverflow {
            axis,
            value: bumped,
        })?;
        return Ok((bumped_i32, rem - cell_size_m));
    }
    if rem < -half {
        let bumped = i128::from(next_cell) - 1;
        let bumped_i32 = i32::try_from(bumped).map_err(|_| OriginError::CellOverflow {
            axis,
            value: bumped,
        })?;
        rem += cell_size_m;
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
    Ok(DVec3::new(
        (cell.0.x as f64) * cell_size_m + local.x,
        (cell.0.y as f64) * cell_size_m + local.y,
        (cell.0.z as f64) * cell_size_m + local.z,
    ))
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
    let dx = (i128::from(target_cell.0.x) - i128::from(ref_cell.0.x)) as f64 * cell_size_m
        + (target_local.x - ref_local.x);
    let dy = (i128::from(target_cell.0.y) - i128::from(ref_cell.0.y)) as f64 * cell_size_m
        + (target_local.y - ref_local.y);
    let dz = (i128::from(target_cell.0.z) - i128::from(ref_cell.0.z)) as f64 * cell_size_m
        + (target_local.z - ref_local.z);
    Ok(DVec3::new(dx, dy, dz).as_vec3())
}

type OriginRootQuery<'w, 's> = Query<
    'w,
    's,
    (
        &'static mut GridCell,
        &'static mut CellLocalOffset,
        &'static mut Transform,
        Option<&'static mut InterpolationHistory>,
        Option<&'static FloatingOriginObserver>,
    ),
    (With<FloatingOriginRoot>, Without<ChildOf>),
>;

fn origin_shift_system(
    config: Res<AshfoxOriginConfig>,
    mut anchor: ResMut<OriginAnchor>,
    mut roots: OriginRootQuery<'_, '_>,
    mut commands: Commands,
) {
    let cell_size = config.cell_size_m;
    let mut observer_count = 0usize;
    let mut next_origin_cell = None;
    for (mut cell, mut local, _, _, observer) in &mut roots {
        if let Ok((norm_cell, norm_local)) = normalize_cell_local(*cell, local.0, cell_size) {
            *cell = norm_cell;
            local.0 = norm_local;
        }
        if observer.is_some() {
            observer_count += 1;
            next_origin_cell = Some(*cell);
        }
    }
    if observer_count != 1 {
        return;
    }
    let Some(next_origin_cell) = next_origin_cell else {
        return;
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
    let shifted = delta_cells != [0, 0, 0];
    if shifted {
        anchor.cell = next_origin_cell;
        anchor.shift_count = anchor.shift_count.wrapping_add(1);
    }

    for (cell, local, mut transform, history, _) in &mut roots {
        if let Ok(rel) = relative_f32(*cell, local.0, anchor.cell, DVec3::ZERO, cell_size) {
            transform.translation = rel;
        }
        if shifted && let Some(mut h) = history {
            h.prev_translation -= delta_meters;
            h.curr_translation -= delta_meters;
        }
    }

    if shifted {
        commands.trigger(OriginShiftEvent {
            previous_cell: prev_origin,
            new_cell: next_origin_cell,
            delta_cells,
            delta_meters,
            delta_local: delta_meters.as_vec3(),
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
