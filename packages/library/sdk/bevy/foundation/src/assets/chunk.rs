//! Chunk metadata (`.meta.json`) schema, validation, and async `AssetLoader`.

use super::{AshfoxManifestError, check_nonneg_finite, invalid};
use crate::{ChunkCoord, WorldChunkFileKind};
use bevy::asset::io::Reader;
use bevy::asset::{Asset, AssetLoader, AssetPath, LoadContext};
use bevy::reflect::TypePath;
use serde::Deserialize;
use serde_json::Value;

/// Closed chunk metadata asset matching `WorldChunkMeta` in `worldChunk.ts`.
#[derive(Asset, TypePath, Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AshfoxChunkMeta {
    /// Chunk X index.
    pub cx: i32,
    /// Chunk Z index.
    pub cz: i32,
    /// World-space AABB minimum `[x, y, z]`.
    pub bounds_min: [f64; 3],
    /// World-space AABB maximum `[x, y, z]`.
    pub bounds_max: [f64; 3],
    /// Minimum chunk terrain elevation.
    pub height_min: f64,
    /// Maximum chunk terrain elevation.
    pub height_max: f64,
    /// Minimum world terrain elevation.
    pub world_height_min: f64,
    /// Maximum world terrain elevation.
    pub world_height_max: f64,
    /// Geometric errors for LOD0..LOD2.
    pub lod_errors: [f64; 3],
    /// Switch distances for LOD0..LOD2.
    pub lod_distances: [f64; 3],
    /// Draw call count at LOD0.
    pub draw_calls_lod0: u32,
    /// Scatter instance count.
    pub scatter_count: u32,
    /// POI count inside chunk.
    pub poi_count: u32,
    /// Settlement IDs intersecting this chunk.
    pub settlements: Vec<String>,
    /// Bridge count inside chunk.
    pub bridge_count: u32,
    /// Cave entrance count inside chunk.
    pub cave_count: u32,
    /// Navigation grid resolution per axis.
    pub nav_res: u32,
    /// Zone IDs intersecting this chunk.
    pub zone_ids: Vec<String>,
    /// Landmark count inside chunk.
    pub landmark_count: u32,
    /// Optional subterranean sidecar path.
    #[serde(default)]
    pub sub_bin_path: Option<String>,
    /// Optional subterranean span count.
    #[serde(default)]
    pub sub_span_count: Option<u32>,
    /// Optional voxel GI sidecar path.
    #[serde(default)]
    pub gi_bin_path: Option<String>,
    /// Optional voxel GI brick count.
    #[serde(default)]
    pub gi_brick_count: Option<u32>,
    /// Optional voxel ray sidecar path.
    #[serde(default)]
    pub ray_bin_path: Option<String>,
    /// Optional voxel ray brick count.
    #[serde(default)]
    pub ray_brick_count: Option<u32>,
    /// Box collider count.
    pub box_collider_count: u32,
    /// Optional box collider records.
    #[serde(default)]
    pub box_colliders: Option<Vec<Value>>,
    /// Optional voxel GI chunk metadata block.
    #[serde(default)]
    pub voxel_gi: Option<Value>,
}

impl AshfoxChunkMeta {
    /// Returns the typed [`ChunkCoord`] of this chunk metadata.
    pub const fn coord(&self) -> ChunkCoord {
        ChunkCoord::new(self.cx, self.cz)
    }
}

fn check_sidecar_pair(
    coord: ChunkCoord,
    path: Option<&str>,
    count: Option<u32>,
    kind: WorldChunkFileKind,
    label: &str,
) -> Result<(), AshfoxManifestError> {
    match (path, count) {
        (None, None) => Ok(()),
        (Some(p), Some(_)) => {
            let expected = coord.file_path(kind);
            if p != expected {
                return Err(invalid(format!("{label} expected '{expected}', got '{p}'")));
            }
            Ok(())
        }
        _ => Err(invalid(format!(
            "{label} path and count must both be present or absent"
        ))),
    }
}

fn parse_chunk_meta(
    bytes: &[u8],
    owner: &AssetPath<'_>,
) -> Result<AshfoxChunkMeta, AshfoxManifestError> {
    let meta: AshfoxChunkMeta = serde_json::from_slice(bytes)?;
    if meta.cx < 0 || meta.cz < 0 {
        return Err(invalid(format!(
            "chunk coordinates must be non-negative: ({}, {})",
            meta.cx, meta.cz
        )));
    }
    let coord = meta.coord();
    if let Some(name) = owner.path().file_name().and_then(|n| n.to_str()) {
        let expected = format!("c_{}_{}.meta.json", coord.cx, coord.cz);
        if name.starts_with("c_") && name != expected {
            return Err(invalid(format!(
                "chunk meta filename '{name}' disagrees with payload '{expected}'"
            )));
        }
    }
    for axis in 0..3 {
        let lo = meta.bounds_min[axis];
        let hi = meta.bounds_max[axis];
        if !lo.is_finite() || !hi.is_finite() || hi < lo {
            return Err(invalid(format!(
                "invalid bounds on axis {axis}: [{lo}, {hi}]"
            )));
        }
        check_nonneg_finite(meta.lod_errors[axis], &format!("lodErrors[{axis}]"))?;
        check_nonneg_finite(meta.lod_distances[axis], &format!("lodDistances[{axis}]"))?;
    }
    if !meta.height_min.is_finite()
        || !meta.height_max.is_finite()
        || meta.height_max < meta.height_min
        || !meta.world_height_min.is_finite()
        || !meta.world_height_max.is_finite()
        || meta.world_height_max < meta.world_height_min
    {
        return Err(invalid("chunk or world height range is invalid"));
    }
    check_sidecar_pair(
        coord,
        meta.sub_bin_path.as_deref(),
        meta.sub_span_count,
        WorldChunkFileKind::Sub,
        "subBin",
    )?;
    check_sidecar_pair(
        coord,
        meta.gi_bin_path.as_deref(),
        meta.gi_brick_count,
        WorldChunkFileKind::Gi,
        "giBin",
    )?;
    check_sidecar_pair(
        coord,
        meta.ray_bin_path.as_deref(),
        meta.ray_brick_count,
        WorldChunkFileKind::Ray,
        "rayBin",
    )?;
    if let Some(ref colliders) = meta.box_colliders
        && colliders.len() != meta.box_collider_count as usize
    {
        return Err(invalid(
            "boxColliderCount disagrees with boxColliders length",
        ));
    }
    if let Some(ref gi) = meta.voxel_gi {
        let obj = gi
            .as_object()
            .ok_or_else(|| invalid("voxelGi must be an object"))?;
        if obj.get("schemaVersion").and_then(Value::as_u64) != Some(1)
            || obj.get("cx").and_then(Value::as_i64) != Some(i64::from(coord.cx))
            || obj.get("cz").and_then(Value::as_i64) != Some(i64::from(coord.cz))
        {
            return Err(invalid(
                "voxelGi header disagrees with chunk coord or schemaVersion",
            ));
        }
    }
    Ok(meta)
}

/// Custom async [`AssetLoader`] matching `.meta.json` (never bare `.json`).
#[derive(Default, TypePath)]
pub struct AshfoxChunkMetaLoader;

impl AssetLoader for AshfoxChunkMetaLoader {
    type Asset = AshfoxChunkMeta;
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
        parse_chunk_meta(&bytes, load_context.path())
    }

    fn extensions(&self) -> &[&str] {
        &["meta.json"]
    }
}
