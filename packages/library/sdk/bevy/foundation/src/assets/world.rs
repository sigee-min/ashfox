//! World manifest (`.world.json`) schema, validation, and async `AssetLoader`.

use super::{
    AshfoxManifestError, check_nonneg_finite, check_positive_finite, invalid,
    resolve_manifest_relative,
};
use crate::{AssetKey, ChunkCoord, WorldChunkFileKind};
use bevy::asset::io::Reader;
use bevy::asset::{Asset, AssetLoader, AssetPath, LoadContext};
use bevy::platform::collections::HashSet;
use bevy::reflect::TypePath;
use serde::{Deserialize, Deserializer};
use serde_json::{Map, Value};

/// Canonical `.world.json` schema version (`worldManifest.ts`).
pub const WORLD_MANIFEST_SCHEMA_VERSION: u32 = 1;
/// Canonical `.height.bin` layout string (`worldManifest.ts`).
pub const WORLD_HEIGHT_BIN_LAYOUT: &str = "column_top_u16";
/// Canonical diurnal stage identifiers (`timeStages.ts`).
pub const WORLD_TIME_STAGES: &[&str] = &["dawn", "noon", "golden_hour", "night"];

const CAMERA_VIEW_KINDS: &[&str] = &["world_spawn", "world_preview", "model", "structure"];
const CAMERA_FOCUS_MODES: &[&str] = &["auto_center", "subject", "distance"];
const CAMERA_FOV_MIN: f64 = 15.0;
const CAMERA_FOV_MAX: f64 = 110.0;
const CAMERA_EV_MIN: f64 = -126.0;
const CAMERA_EV_MAX: f64 = 127.0;

/// Validated `cameraSpawn.camera.exposure` block (`CAMERA_EXPOSURE_WIRE`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WorldCameraExposure {
    /// Base exposure value from the selected look.
    pub exposure_ev: f64,
    /// Camera EV compensation offset.
    pub ev_compensation: f64,
    /// Fixed target EV (`exposure_ev + ev_compensation`, in `[-126, 127]`).
    pub target_ev: f64,
}

/// Validated `cameraSpawn.camera` block (`ResolvedCamera` in `camera.ts`).
#[derive(Debug, Clone, PartialEq)]
pub struct WorldResolvedCamera {
    /// View kind (always `"world_spawn"` for `cameraSpawn.camera`).
    pub view_kind: String,
    /// Non-empty camera preset identifier.
    pub preset: String,
    /// Vertical FOV in degrees (`[15, 110]`).
    pub fov: f64,
    /// Focus mode (`auto_center`, `subject`, or `distance`).
    pub focus: String,
    /// Fallback camera distance in meters (positive float32 range).
    pub distance: f64,
    /// Validated exposure contract.
    pub exposure: WorldCameraExposure,
}

/// Validated `cameraSpawn` block (`WORLD_SPAWN_WIRE` in `worldManifest.ts`).
#[derive(Debug, Clone, PartialEq)]
pub struct WorldCameraSpawn {
    /// Spawn camera position `[x, y, z]` in world meters.
    pub position: [f64; 3],
    /// Spawn camera look target `[x, y, z]` in world meters.
    pub target: [f64; 3],
    /// Vertical FOV in degrees (matches `camera.fov`).
    pub fov_deg: f64,
    /// Minimum orbit distance in meters (`> 0`).
    pub min_distance: f64,
    /// Maximum orbit distance in meters (`> 0`).
    pub max_distance: f64,
    /// Resolved `world_spawn` camera contract.
    pub camera: WorldResolvedCamera,
}

fn deserialize_present<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}

/// Closed `heightBin` decode contract (`WORLD_HEIGHT_BIN_WIRE`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldHeightBinFormat {
    /// Must be `"column_top_u16"`.
    pub layout: String,
    /// Grid samples per axis (`>= 1`).
    pub samples_per_axis: u32,
    /// Sample spacing in meters (`> 0`).
    pub spacing: f64,
    /// Minimum encoded elevation.
    pub decode_min: f64,
    /// Maximum encoded elevation (`> decode_min`).
    pub decode_max: f64,
}

/// Required grid coordinates of each entry in `world.chunks[]` (`WORLD_CHUNK_WIRE`).
#[derive(Debug, Clone, Deserialize)]
pub struct WorldChunkRef {
    /// Chunk X index (`0 <= cx < chunksPerAxis`).
    pub cx: i32,
    /// Chunk Z index (`0 <= cz < chunksPerAxis`).
    pub cz: i32,
}

impl WorldChunkRef {
    /// Returns the typed [`ChunkCoord`] for this entry.
    pub const fn coord(&self) -> ChunkCoord {
        ChunkCoord::new(self.cx, self.cz)
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorldManifestWire {
    schema_version: u32,
    id: AssetKey,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    streaming: Option<bool>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    edge: Option<String>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    playable_bounds: Option<Value>,
    #[serde(default, deserialize_with = "deserialize_present")]
    camera_spawn: Option<Value>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    previews: Option<Vec<Value>>,
    size: f64,
    chunk_size: f64,
    chunks_per_axis: u32,
    sea_level: f64,
    #[serde(default)]
    ocean_floor: Option<f64>,
    height_min: f64,
    height_max: f64,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    atmosphere: Option<Value>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    ambience: Option<Value>,
    #[serde(default, deserialize_with = "deserialize_present")]
    world_state: Option<Value>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    regions: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    settlements: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    roads: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    rivers: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    caves: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    waterfalls: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    lakes: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    water: Option<Vec<Value>>,
    #[serde(default)]
    water_flow_speed: Option<f64>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    crossings: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    bridges: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    pois: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    landmarks: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    zones: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    nav_graph: Option<Value>,
    #[serde(default)]
    horizon_file: Option<String>,
    height_bin: WorldHeightBinFormat,
    #[serde(default)]
    texture_files: Option<Vec<String>>,
    #[serde(default)]
    canopy_file: Option<String>,
    chunks: Vec<WorldChunkRef>,
}

/// Validated `.world.json` asset with owning-manifest-relative sidecar paths.
#[derive(Asset, TypePath, Debug, Clone)]
pub struct AshfoxWorldManifest {
    /// World identifier.
    pub id: AssetKey,
    /// Schema version (`1`).
    pub schema_version: u32,
    /// Total world span in meters.
    pub size: f64,
    /// Chunk span in meters.
    pub chunk_size: f64,
    /// Number of chunks along each axis.
    pub chunks_per_axis: u32,
    /// Sea level elevation in meters.
    pub sea_level: f64,
    /// Minimum world terrain elevation.
    pub height_min: f64,
    /// Maximum world terrain elevation.
    pub height_max: f64,
    /// Decode contract for `.height.bin` sidecars.
    pub height_bin: WorldHeightBinFormat,
    /// Validated, duplicate-free chunk coordinates.
    pub chunks: Vec<ChunkCoord>,
    /// Validated optional `worldState.defaultStage` (`WORLD_TIME_STAGES`).
    pub default_stage: Option<&'static str>,
    /// Validated optional `cameraSpawn` contract.
    pub camera_spawn: Option<WorldCameraSpawn>,
    /// Resolved optional horizon GLB path.
    pub horizon_path: Option<AssetPath<'static>>,
    /// Resolved optional canopy GLB path.
    pub canopy_path: Option<AssetPath<'static>>,
    /// Resolved shared terrain texture paths.
    pub texture_paths: Vec<AssetPath<'static>>,
    /// Owning manifest path used to resolve per-chunk sidecars.
    pub owner_path: AssetPath<'static>,
}

impl AshfoxWorldManifest {
    /// Resolves any canonical chunk wire file (`worldChunkFile`) relative to this world manifest.
    pub fn chunk_file_path(
        &self,
        coord: ChunkCoord,
        kind: WorldChunkFileKind,
    ) -> Result<AssetPath<'static>, AshfoxManifestError> {
        resolve_manifest_relative(&self.owner_path, &coord.file_path(kind))
    }
}

fn check_closed_record<'a>(
    value: &'a Value,
    allowed: &[&str],
    label: &str,
) -> Result<&'a Map<String, Value>, AshfoxManifestError> {
    let obj = value
        .as_object()
        .ok_or_else(|| invalid(format!("{label} must be an object")))?;
    if let Some(unknown) = obj.keys().find(|k| !allowed.contains(&k.as_str())) {
        return Err(invalid(format!("{label} has unknown field '{unknown}'")));
    }
    Ok(obj)
}

fn parse_finite(value: &Value, field: &str) -> Result<f64, AshfoxManifestError> {
    value
        .as_f64()
        .filter(|v| v.is_finite())
        .ok_or_else(|| invalid(format!("{field} must be a finite number")))
}

fn parse_positive(value: &Value, field: &str) -> Result<f64, AshfoxManifestError> {
    let v = parse_finite(value, field)?;
    check_positive_finite(v, field)?;
    Ok(v)
}

fn parse_vec3(value: &Value, field: &str) -> Result<[f64; 3], AshfoxManifestError> {
    let arr = value
        .as_array()
        .filter(|a| a.len() == 3)
        .ok_or_else(|| invalid(format!("{field} must be a 3-number array")))?;
    Ok([
        parse_finite(&arr[0], &format!("{field}[0]"))?,
        parse_finite(&arr[1], &format!("{field}[1]"))?,
        parse_finite(&arr[2], &format!("{field}[2]"))?,
    ])
}

fn parse_text(value: &Value, field: &str) -> Result<String, AshfoxManifestError> {
    let s = value
        .as_str()
        .ok_or_else(|| invalid(format!("{field} must be a string")))?;
    if s.is_empty() {
        return Err(invalid(format!("{field} must be non-empty")));
    }
    Ok(s.to_owned())
}

fn parse_enum(value: &Value, allowed: &[&str], field: &str) -> Result<String, AshfoxManifestError> {
    let s = parse_text(value, field)?;
    if !allowed.contains(&s.as_str()) {
        return Err(invalid(format!("{field} '{s}' is not a valid value")));
    }
    Ok(s)
}

fn parse_camera_exposure(value: &Value) -> Result<WorldCameraExposure, AshfoxManifestError> {
    const KEYS: &[&str] = &["exposureEv", "evCompensation", "targetEv"];
    let label = "cameraSpawn.camera.exposure";
    let obj = check_closed_record(value, KEYS, label)?;
    let exposure_ev = obj
        .get("exposureEv")
        .map(|v| parse_finite(v, "cameraSpawn.camera.exposure.exposureEv"))
        .transpose()?;
    let ev_compensation = obj
        .get("evCompensation")
        .map(|v| parse_finite(v, "cameraSpawn.camera.exposure.evCompensation"))
        .transpose()?;
    let target_ev = obj
        .get("targetEv")
        .map(|v| parse_finite(v, "cameraSpawn.camera.exposure.targetEv"))
        .transpose()?;
    let miss = |k| invalid(format!("{label} is missing required field '{k}'"));
    let exposure_ev = exposure_ev.ok_or_else(|| miss("exposureEv"))?;
    let ev_compensation = ev_compensation.ok_or_else(|| miss("evCompensation"))?;
    let target_ev = target_ev.ok_or_else(|| miss("targetEv"))?;
    if target_ev != exposure_ev + ev_compensation {
        return Err(invalid(format!(
            "{label}.targetEv must equal exposureEv plus evCompensation"
        )));
    }
    if !(CAMERA_EV_MIN..=CAMERA_EV_MAX).contains(&target_ev) {
        return Err(invalid(format!(
            "{label}.targetEv must be in [{CAMERA_EV_MIN}, {CAMERA_EV_MAX}], got {target_ev}"
        )));
    }
    Ok(WorldCameraExposure {
        exposure_ev,
        ev_compensation,
        target_ev,
    })
}

fn parse_resolved_camera(value: &Value) -> Result<WorldResolvedCamera, AshfoxManifestError> {
    const KEYS: &[&str] = &["viewKind", "preset", "fov", "focus", "distance", "exposure"];
    let label = "cameraSpawn.camera";
    let obj = check_closed_record(value, KEYS, label)?;
    let view_kind = obj
        .get("viewKind")
        .map(|v| parse_enum(v, CAMERA_VIEW_KINDS, "cameraSpawn.camera.viewKind"))
        .transpose()?;
    let preset = obj
        .get("preset")
        .map(|v| parse_text(v, "cameraSpawn.camera.preset"))
        .transpose()?;
    let fov = obj
        .get("fov")
        .map(|v| parse_positive(v, "cameraSpawn.camera.fov"))
        .transpose()?;
    let focus = obj
        .get("focus")
        .map(|v| parse_enum(v, CAMERA_FOCUS_MODES, "cameraSpawn.camera.focus"))
        .transpose()?;
    let distance = obj
        .get("distance")
        .map(|v| parse_positive(v, "cameraSpawn.camera.distance"))
        .transpose()?;
    let exposure = obj.get("exposure").map(parse_camera_exposure).transpose()?;
    let miss = |k| invalid(format!("{label} is missing required field '{k}'"));
    let view_kind = view_kind.ok_or_else(|| miss("viewKind"))?;
    let preset = preset.ok_or_else(|| miss("preset"))?;
    let fov = fov.ok_or_else(|| miss("fov"))?;
    let focus = focus.ok_or_else(|| miss("focus"))?;
    let distance = distance.ok_or_else(|| miss("distance"))?;
    let exposure = exposure.ok_or_else(|| miss("exposure"))?;
    if !(f64::from(f32::from_bits(1))..=f64::from(f32::MAX)).contains(&distance) {
        return Err(invalid(format!(
            "{label}.distance must fit positive Float32, got {distance}"
        )));
    }
    if !(CAMERA_FOV_MIN..=CAMERA_FOV_MAX).contains(&fov) {
        return Err(invalid(format!(
            "{label}.fov must be in [{CAMERA_FOV_MIN}, {CAMERA_FOV_MAX}], got {fov}"
        )));
    }
    Ok(WorldResolvedCamera {
        view_kind,
        preset,
        fov,
        focus,
        distance,
        exposure,
    })
}

fn parse_camera_spawn(value: &Value) -> Result<WorldCameraSpawn, AshfoxManifestError> {
    const KEYS: &[&str] = &[
        "position",
        "target",
        "fovDeg",
        "minDistance",
        "maxDistance",
        "camera",
    ];
    let label = "cameraSpawn";
    let obj = check_closed_record(value, KEYS, label)?;
    let position = obj
        .get("position")
        .map(|v| parse_vec3(v, "cameraSpawn.position"))
        .transpose()?;
    let target = obj
        .get("target")
        .map(|v| parse_vec3(v, "cameraSpawn.target"))
        .transpose()?;
    let fov_deg = obj
        .get("fovDeg")
        .map(|v| parse_positive(v, "cameraSpawn.fovDeg"))
        .transpose()?;
    let min_distance = obj
        .get("minDistance")
        .map(|v| parse_positive(v, "cameraSpawn.minDistance"))
        .transpose()?;
    let max_distance = obj
        .get("maxDistance")
        .map(|v| parse_positive(v, "cameraSpawn.maxDistance"))
        .transpose()?;
    let camera = obj.get("camera").map(parse_resolved_camera).transpose()?;
    let miss = |k| invalid(format!("{label} is missing required field '{k}'"));
    let position = position.ok_or_else(|| miss("position"))?;
    let target = target.ok_or_else(|| miss("target"))?;
    let fov_deg = fov_deg.ok_or_else(|| miss("fovDeg"))?;
    let min_distance = min_distance.ok_or_else(|| miss("minDistance"))?;
    let max_distance = max_distance.ok_or_else(|| miss("maxDistance"))?;
    let camera = camera.ok_or_else(|| miss("camera"))?;
    if camera.view_kind != "world_spawn" {
        return Err(invalid(format!(
            "cameraSpawn.camera.viewKind must be 'world_spawn', got '{}'",
            camera.view_kind
        )));
    }
    if fov_deg != camera.fov {
        return Err(invalid(format!(
            "cameraSpawn.fovDeg ({fov_deg}) must match camera.fov ({})",
            camera.fov
        )));
    }
    Ok(WorldCameraSpawn {
        position,
        target,
        fov_deg,
        min_distance,
        max_distance,
        camera,
    })
}

fn parse_time_stage(value: &Value) -> Option<&'static str> {
    let stage = value.as_str()?;
    WORLD_TIME_STAGES.iter().copied().find(|&s| s == stage)
}

fn is_look_hex(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        let bytes = s.as_bytes();
        bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(u8::is_ascii_hexdigit)
    })
}

fn parse_world_state(value: &Value) -> Result<Option<&'static str>, AshfoxManifestError> {
    let obj = value
        .as_object()
        .ok_or_else(|| invalid("worldState must be an object"))?;
    if let Some(raw) = obj.get("urbanStageLighting")
        && !raw.is_boolean()
    {
        return Err(invalid("worldState.urbanStageLighting must be a boolean"));
    }
    let default_stage = match obj.get("defaultStage") {
        Some(raw) => Some(
            parse_time_stage(raw)
                .ok_or_else(|| invalid("worldState.defaultStage is not a time stage"))?,
        ),
        None => None,
    };
    if let Some(raw) = obj.get("timeStages") {
        let stages = raw
            .as_array()
            .ok_or_else(|| invalid("worldState.timeStages must be a list"))?;
        for (i, entry) in stages.iter().enumerate() {
            let record = entry
                .as_object()
                .filter(|o| o.get("stage").and_then(parse_time_stage).is_some())
                .ok_or_else(|| {
                    invalid(format!(
                        "worldState.timeStages[{i}].stage is not a time stage"
                    ))
                })?;
            for key in ["skyColor", "horizonColor", "fogColor"] {
                if let Some(color) = record.get(key)
                    && !is_look_hex(color)
                {
                    return Err(invalid(format!(
                        "worldState.timeStages[{i}].{key} must be a #RRGGBB color"
                    )));
                }
            }
        }
    }
    Ok(default_stage)
}

fn parse_world_manifest(
    bytes: &[u8],
    owner: &AssetPath<'_>,
) -> Result<AshfoxWorldManifest, AshfoxManifestError> {
    let w: WorldManifestWire = serde_json::from_slice(bytes)?;
    if w.schema_version != WORLD_MANIFEST_SCHEMA_VERSION {
        return Err(invalid(format!(
            "world schemaVersion must be {WORLD_MANIFEST_SCHEMA_VERSION}, got {}",
            w.schema_version
        )));
    }
    check_positive_finite(w.size, "size")?;
    check_positive_finite(w.chunk_size, "chunkSize")?;
    if w.chunks_per_axis == 0 {
        return Err(invalid("chunksPerAxis must be >= 1"));
    }
    let span = w.chunk_size * f64::from(w.chunks_per_axis);
    if (span - w.size).abs() > 1e-6 * w.size {
        return Err(invalid(format!(
            "chunkSize * chunksPerAxis ({span}) does not equal size ({})",
            w.size
        )));
    }
    if !w.sea_level.is_finite() || !w.height_min.is_finite() || !w.height_max.is_finite() {
        return Err(invalid("seaLevel/heightMin/heightMax must be finite"));
    }
    if let Some(floor) = w.ocean_floor
        && !floor.is_finite()
    {
        return Err(invalid("oceanFloor must be finite"));
    }
    if w.height_max < w.height_min {
        return Err(invalid("heightMax is below heightMin"));
    }
    if let Some(speed) = w.water_flow_speed {
        check_nonneg_finite(speed, "waterFlowSpeed")?;
    }
    let camera_spawn = w
        .camera_spawn
        .as_ref()
        .map(parse_camera_spawn)
        .transpose()?;
    let default_stage = w
        .world_state
        .as_ref()
        .map(parse_world_state)
        .transpose()?
        .flatten();
    if w.height_bin.layout != WORLD_HEIGHT_BIN_LAYOUT
        || w.height_bin.samples_per_axis == 0
        || !w.height_bin.spacing.is_finite()
        || w.height_bin.spacing <= 0.0
        || !w.height_bin.decode_min.is_finite()
        || !w.height_bin.decode_max.is_finite()
        || w.height_bin.decode_max <= w.height_bin.decode_min
    {
        return Err(invalid("invalid heightBin decode contract"));
    }
    let per_axis =
        i32::try_from(w.chunks_per_axis).map_err(|_| invalid("chunksPerAxis exceeds i32 range"))?;
    let mut seen = HashSet::with_capacity(w.chunks.len());
    let mut chunks = Vec::with_capacity(w.chunks.len());
    for (i, c) in w.chunks.iter().enumerate() {
        if c.cx < 0 || c.cz < 0 || c.cx >= per_axis || c.cz >= per_axis {
            return Err(invalid(format!(
                "chunks[{i}] ({}, {}) is outside grid 0..{per_axis}",
                c.cx, c.cz
            )));
        }
        let coord = c.coord();
        if !seen.insert(coord) {
            return Err(invalid(format!("chunks[{i}] duplicates chunk {coord}")));
        }
        chunks.push(coord);
    }
    let horizon_path = w
        .horizon_file
        .as_deref()
        .map(|p| resolve_manifest_relative(owner, p))
        .transpose()?;
    let canopy_path = w
        .canopy_file
        .as_deref()
        .map(|p| resolve_manifest_relative(owner, p))
        .transpose()?;
    let texture_paths = w
        .texture_files
        .unwrap_or_default()
        .iter()
        .map(|p| resolve_manifest_relative(owner, p))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(AshfoxWorldManifest {
        id: w.id,
        schema_version: w.schema_version,
        size: w.size,
        chunk_size: w.chunk_size,
        chunks_per_axis: w.chunks_per_axis,
        sea_level: w.sea_level,
        height_min: w.height_min,
        height_max: w.height_max,
        height_bin: w.height_bin,
        chunks,
        default_stage,
        camera_spawn,
        horizon_path,
        canopy_path,
        texture_paths,
        owner_path: owner.clone_owned(),
    })
}

/// Custom async [`AssetLoader`] matching `.world.json` (never bare `.json`).
#[derive(Default, TypePath)]
pub struct AshfoxWorldManifestLoader;

impl AssetLoader for AshfoxWorldManifestLoader {
    type Asset = AshfoxWorldManifest;
    type Settings = ();
    type Error = AshfoxManifestError;

    async fn load(
        &self,
        reader: &mut dyn Reader,
        _settings: &Self::Settings,
        load_context: &mut LoadContext<'_>,
    ) -> Result<Self::Asset, Self::Error> {
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).await?;
        parse_world_manifest(&bytes, load_context.path())
    }

    fn extensions(&self) -> &[&str] {
        &["world.json"]
    }
}
