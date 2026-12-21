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
use serde::Deserialize;
use serde_json::Value;

/// Canonical `.world.json` schema version (`worldManifest.ts`).
pub const WORLD_MANIFEST_SCHEMA_VERSION: u32 = 1;
/// Canonical `.height.bin` layout string (`worldManifest.ts`).
pub const WORLD_HEIGHT_BIN_LAYOUT: &str = "column_top_u16";
/// Canonical diurnal stage identifiers (`timeStages.ts`).
pub const WORLD_TIME_STAGES: &[&str] = &["dawn", "noon", "golden_hour", "night"];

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
    #[serde(default)]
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
    #[serde(default)]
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
    if let Some(ref spawn) = w.camera_spawn
        && let Some(fov) = spawn.get("fovDeg").and_then(Value::as_f64)
    {
        check_positive_finite(fov, "cameraSpawn.fovDeg")?;
    }
    if let Some(ref state) = w.world_state
        && let Some(stage) = state.get("defaultStage").and_then(Value::as_str)
        && !WORLD_TIME_STAGES.contains(&stage)
    {
        return Err(invalid(format!(
            "worldState.defaultStage '{stage}' is not a valid stage"
        )));
    }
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
