//! Opt-in client asset source normalizing Ashfox CLI GLBs ahead of stock `bevy_gltf`.
//!
//! Normalizes `EXT_meshopt_compression`, `KHR_mesh_quantization`, `EXT_mesh_gpu_instancing`,
//! and per-slot `KHR_texture_transform` asynchronously inside an [`ErasedAssetReader`] wrapper
//! before Bevy 0.20.1's `GltfLoader` parses the document. Preserves labels,
//! relative asset resolution, dependency tracking, source identity, extras,
//! animations, skins, and all material channels.

mod instances;
mod material;
mod mesh;

use crate::delivery::TerrainArraysDescriptor;
use bevy::app::App;
use bevy::asset::io::{
    AssetReaderError, AssetSourceBuilder, AssetSourceId, ErasedAssetReader, PathStream, Reader,
    VecReader,
};
use bevy::asset::{AssetApp, AsyncReadExt};
use bevy::tasks::BoxedFuture;
use serde_json::Value;
use std::collections::HashSet;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use thiserror::Error;

const GLB_MAGIC: u32 = 0x4654_6C67;
const GLB_VERSION: u32 = 2;
const CHUNK_JSON: u32 = 0x4E4F_534A;
const CHUNK_BIN: u32 = 0x004E_4942;
const READ_CHUNK_BYTES: usize = 64 * 1024;

pub(crate) const EXT_MESHOPT: &str = "EXT_meshopt_compression";
pub(crate) const EXT_QUANTIZATION: &str = "KHR_mesh_quantization";
pub(crate) const EXT_TEX_TRANSFORM: &str = "KHR_texture_transform";
pub(crate) const EXT_GPU_INSTANCING: &str = "EXT_mesh_gpu_instancing";

/// Required glTF extensions supported natively by Bevy 0.20.1 (`bevy_gltf` enabled features).
const BEVY_SUPPORTED_REQUIRED_EXTS: &[&str] = &[
    "KHR_lights_punctual",
    "KHR_materials_transmission",
    "KHR_materials_ior",
    "KHR_materials_specular",
    "KHR_materials_volume",
    "KHR_materials_unlit",
    "KHR_materials_emissive_strength",
    EXT_TEX_TRANSFORM,
];

/// Hard allocation and structural bounds enforced before decoding any GLB bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GlbDecodeLimits {
    /// Maximum accepted raw GLB input byte length.
    pub max_input_bytes: usize,
    /// Maximum accepted JSON chunk byte length.
    pub max_json_bytes: usize,
    /// Maximum decoded byte length for any single bufferView or expanded attribute buffer.
    pub max_view_bytes: usize,
    /// Maximum cumulative decoded/rebuilt BIN byte length across the whole GLB.
    pub max_total_decoded_bytes: usize,
    /// Maximum number of bufferViews permitted in one GLB.
    pub max_buffer_views: usize,
    /// Maximum number of accessors permitted in one GLB.
    pub max_accessors: usize,
}

impl Default for GlbDecodeLimits {
    fn default() -> Self {
        Self {
            max_input_bytes: 64 * 1024 * 1024,
            max_json_bytes: 32 * 1024 * 1024,
            max_view_bytes: 64 * 1024 * 1024,
            max_total_decoded_bytes: 256 * 1024 * 1024,
            max_buffer_views: 65_536,
            max_accessors: 65_536,
        }
    }
}

/// Fail-closed GLB normalization error with asset path and extension diagnostics.
#[derive(Debug, Error)]
pub enum GlbNormalizeError {
    /// GLB container header, chunk layout, or JSON payload is malformed.
    #[error("GLB '{path}': invalid container or document: {reason}")]
    InvalidContainer {
        /// Asset path for diagnostics.
        path: String,
        /// Specific structural failure reason.
        reason: String,
    },
    /// Required glTF extension is neither normalized by this crate nor supported by Bevy 0.20.1.
    #[error("GLB '{path}': unsupported required extension '{extension}'")]
    UnsupportedRequiredExtension {
        /// Asset path for diagnostics.
        path: String,
        /// Unsupported extension identifier.
        extension: String,
    },
    /// Invalid or corrupt `EXT_meshopt_compression` view payload or descriptor.
    #[error("GLB '{path}': extension '{extension}': {reason}")]
    Extension {
        /// Asset path for diagnostics.
        path: String,
        /// Extension name (`EXT_meshopt_compression`, `KHR_mesh_quantization`, `KHR_texture_transform`, `EXT_mesh_gpu_instancing`).
        extension: &'static str,
        /// Specific validation or decode failure reason.
        reason: String,
    },
    /// Decoded size or item count exceeded configured [`GlbDecodeLimits`].
    #[error("GLB '{path}': limit exceeded ({extension}): {reason}")]
    LimitExceeded {
        /// Asset path for diagnostics.
        path: String,
        /// Responsible stage or extension name.
        extension: &'static str,
        /// Specific limit failure.
        reason: String,
    },
}

/// Output bytes and diagnostic metrics returned by [`normalize_glb`].
#[derive(Debug, Clone)]
pub struct GlbNormalizeStats {
    /// Normalized GLB bytes (or unchanged original bytes when no rewrite was needed).
    pub bytes: Vec<u8>,
    /// True when the GLB was decoded or rewritten; false on plain GLB pass-through.
    pub modified: bool,
    /// Elapsed wall-clock time spent validating and normalizing this GLB.
    pub decode_time: Duration,
    /// Peak working buffer bytes tracked during decoding and rebuilding.
    pub peak_bytes: usize,
    /// Original `extensionsUsed` declared in the input GLB.
    pub extensions_used: Vec<String>,
    /// Original `extensionsRequired` declared in the input GLB.
    pub extensions_required: Vec<String>,
    /// Number of `EXT_meshopt_compression` bufferViews decompressed.
    pub decompressed_views: usize,
    /// Number of quantized vertex/morph accessors dequantized.
    pub dequantized_accessors: usize,
    /// Number of unique UV accessor transforms baked to `f32`.
    pub baked_uv_channels: usize,
}

#[derive(Default)]
pub(crate) struct PeakTracker {
    current: usize,
    peak: usize,
}

impl PeakTracker {
    pub(crate) fn add(&mut self, bytes: usize) {
        self.current = self.current.saturating_add(bytes);
        if self.current > self.peak {
            self.peak = self.current;
        }
    }

    pub(crate) fn sub(&mut self, bytes: usize) {
        self.current = self.current.saturating_sub(bytes);
    }

    pub(crate) fn peak(&self) -> usize {
        self.peak
    }
}

pub(crate) fn invalid_container(path: &str, reason: impl Into<String>) -> GlbNormalizeError {
    GlbNormalizeError::InvalidContainer {
        path: path.to_owned(),
        reason: reason.into(),
    }
}

pub(crate) fn ext_err(
    path: &str,
    extension: &'static str,
    reason: impl Into<String>,
) -> GlbNormalizeError {
    GlbNormalizeError::Extension {
        path: path.to_owned(),
        extension,
        reason: reason.into(),
    }
}

pub(crate) fn limit_err(
    path: &str,
    extension: &'static str,
    reason: impl Into<String>,
) -> GlbNormalizeError {
    GlbNormalizeError::LimitExceeded {
        path: path.to_owned(),
        extension,
        reason: reason.into(),
    }
}

pub(crate) fn checked_slice<'a>(
    buf: &'a [u8],
    offset: usize,
    len: usize,
    path: &str,
    extension: &'static str,
    ctx: &str,
) -> Result<&'a [u8], GlbNormalizeError> {
    let end = offset
        .checked_add(len)
        .ok_or_else(|| ext_err(path, extension, format!("{ctx}: offset+length overflow")))?;
    buf.get(offset..end).ok_or_else(|| {
        ext_err(
            path,
            extension,
            format!(
                "{ctx}: range {offset}..{end} exceeds buffer length {}",
                buf.len()
            ),
        )
    })
}

pub(crate) fn json_usize(
    v: &Value,
    key: &str,
    path: &str,
    extension: &'static str,
    ctx: &str,
) -> Result<usize, GlbNormalizeError> {
    let raw = v.get(key).and_then(Value::as_u64).ok_or_else(|| {
        ext_err(
            path,
            extension,
            format!("{ctx}: missing unsigned integer '{key}'"),
        )
    })?;
    usize::try_from(raw)
        .map_err(|_| ext_err(path, extension, format!("{ctx}: '{key}' overflows usize")))
}

pub(crate) fn json_opt_usize(
    v: &Value,
    key: &str,
    path: &str,
    extension: &'static str,
    ctx: &str,
) -> Result<Option<usize>, GlbNormalizeError> {
    match v.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(val) => val
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .map(Some)
            .ok_or_else(|| {
                ext_err(
                    path,
                    extension,
                    format!("{ctx}: invalid unsigned integer '{key}'"),
                )
            }),
    }
}

pub(crate) fn component_byte_size(component_type: u64) -> Option<usize> {
    match component_type {
        5120 | 5121 => Some(1),
        5122 | 5123 => Some(2),
        5125 | 5126 => Some(4),
        _ => None,
    }
}

pub(crate) fn type_component_count(ty: &str) -> Option<usize> {
    match ty {
        "SCALAR" => Some(1),
        "VEC2" => Some(2),
        "VEC3" => Some(3),
        "VEC4" => Some(4),
        "MAT2" => Some(4),
        "MAT3" => Some(9),
        "MAT4" => Some(16),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct AccessorLayout {
    pub(crate) offset: usize,
    pub(crate) stride: usize,
    pub(crate) count: usize,
    pub(crate) component_type: u64,
    pub(crate) components: usize,
    pub(crate) normalized: bool,
    pub(crate) elem_size: usize,
}

pub(crate) fn accessor_layout(
    doc: &Value,
    bin: &[u8],
    idx: usize,
    path: &str,
    extension: &'static str,
    ctx: &str,
) -> Result<AccessorLayout, GlbNormalizeError> {
    let acc = doc
        .get("accessors")
        .and_then(Value::as_array)
        .and_then(|a| a.get(idx))
        .ok_or_else(|| {
            ext_err(
                path,
                extension,
                format!("{ctx}: accessor[{idx}] out of range"),
            )
        })?;
    if acc.get("sparse").is_some() {
        return Err(ext_err(
            path,
            extension,
            format!("{ctx}: sparse accessor[{idx}] is not supported"),
        ));
    }
    let bv_idx = json_usize(acc, "bufferView", path, extension, ctx)?;
    let bv = doc
        .get("bufferViews")
        .and_then(Value::as_array)
        .and_then(|a| a.get(bv_idx))
        .ok_or_else(|| {
            ext_err(
                path,
                extension,
                format!("{ctx}: accessor[{idx}] bufferView[{bv_idx}] out of range"),
            )
        })?;
    let buf_idx = json_opt_usize(bv, "buffer", path, extension, ctx)?.unwrap_or(0);
    if buf_idx != 0 {
        return Err(ext_err(
            path,
            extension,
            format!("{ctx}: accessor[{idx}] references external buffer[{buf_idx}]"),
        ));
    }
    let component_type = acc
        .get("componentType")
        .and_then(Value::as_u64)
        .ok_or_else(|| {
            ext_err(
                path,
                extension,
                format!("{ctx}: accessor[{idx}] missing componentType"),
            )
        })?;
    let comp_size = component_byte_size(component_type).ok_or_else(|| {
        ext_err(
            path,
            extension,
            format!("{ctx}: accessor[{idx}] unsupported componentType {component_type}"),
        )
    })?;
    let ty = acc.get("type").and_then(Value::as_str).ok_or_else(|| {
        ext_err(
            path,
            extension,
            format!("{ctx}: accessor[{idx}] missing type"),
        )
    })?;
    let components = type_component_count(ty).ok_or_else(|| {
        ext_err(
            path,
            extension,
            format!("{ctx}: accessor[{idx}] unsupported type '{ty}'"),
        )
    })?;
    let elem_size = comp_size
        .checked_mul(components)
        .ok_or_else(|| ext_err(path, extension, format!("{ctx}: element size overflow")))?;
    let count = json_usize(acc, "count", path, extension, ctx)?;
    let normalized = acc
        .get("normalized")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let bv_off = json_opt_usize(bv, "byteOffset", path, extension, ctx)?.unwrap_or(0);
    let bv_len = json_usize(bv, "byteLength", path, extension, ctx)?;
    let acc_off = json_opt_usize(acc, "byteOffset", path, extension, ctx)?.unwrap_or(0);
    let stride = json_opt_usize(bv, "byteStride", path, extension, ctx)?.unwrap_or(elem_size);
    if stride < elem_size || (bv.get("byteStride").is_some() && !stride.is_multiple_of(4)) {
        return Err(ext_err(
            path,
            extension,
            format!(
                "{ctx}: accessor[{idx}] invalid byteStride {stride} for element size {elem_size}"
            ),
        ));
    }
    let span = if count == 0 {
        0
    } else {
        (count - 1)
            .checked_mul(stride)
            .and_then(|n| n.checked_add(elem_size))
            .ok_or_else(|| {
                ext_err(
                    path,
                    extension,
                    format!("{ctx}: accessor[{idx}] span overflow"),
                )
            })?
    };
    let bv_end = acc_off.checked_add(span).ok_or_else(|| {
        ext_err(
            path,
            extension,
            format!("{ctx}: accessor[{idx}] offset overflow"),
        )
    })?;
    if bv_end > bv_len {
        return Err(ext_err(
            path,
            extension,
            format!(
                "{ctx}: accessor[{idx}] span {acc_off}..{bv_end} exceeds bufferView[{bv_idx}] length {bv_len}"
            ),
        ));
    }
    let offset = bv_off.checked_add(acc_off).ok_or_else(|| {
        ext_err(
            path,
            extension,
            format!("{ctx}: accessor[{idx}] buffer offset overflow"),
        )
    })?;
    checked_slice(bin, offset, span, path, extension, ctx)?;
    Ok(AccessorLayout {
        offset,
        stride,
        count,
        component_type,
        components,
        normalized,
        elem_size,
    })
}

pub(crate) fn read_component_f64(
    bytes: &[u8],
    component_type: u64,
    normalized: bool,
    path: &str,
    extension: &'static str,
) -> Result<f64, GlbNormalizeError> {
    let val = match component_type {
        5120 => {
            let v = i8::from_le_bytes([bytes[0]]);
            if normalized {
                (f64::from(v) / 127.0).max(-1.0)
            } else {
                f64::from(v)
            }
        }
        5121 => {
            let v = bytes[0];
            if normalized {
                f64::from(v) / 255.0
            } else {
                f64::from(v)
            }
        }
        5122 => {
            let v = i16::from_le_bytes([bytes[0], bytes[1]]);
            if normalized {
                (f64::from(v) / 32767.0).max(-1.0)
            } else {
                f64::from(v)
            }
        }
        5123 => {
            let v = u16::from_le_bytes([bytes[0], bytes[1]]);
            if normalized {
                f64::from(v) / 65535.0
            } else {
                f64::from(v)
            }
        }
        5126 => f64::from(f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])),
        _ => {
            return Err(ext_err(
                path,
                extension,
                format!("unsupported float-convertible componentType {component_type}"),
            ));
        }
    };
    if !val.is_finite() {
        return Err(ext_err(
            path,
            extension,
            "non-finite vertex attribute value",
        ));
    }
    Ok(val)
}

pub(crate) fn check_view_len(
    len: usize,
    limits: &GlbDecodeLimits,
    path: &str,
    extension: &'static str,
    ctx: &str,
) -> Result<(), GlbNormalizeError> {
    if len > limits.max_view_bytes {
        return Err(limit_err(
            path,
            extension,
            format!(
                "{ctx}: size {len} exceeds view limit {}",
                limits.max_view_bytes
            ),
        ));
    }
    Ok(())
}

pub(crate) fn checked_aligned_len(
    current: usize,
    add: usize,
    limits: &GlbDecodeLimits,
    path: &str,
    extension: &'static str,
) -> Result<(usize, usize), GlbNormalizeError> {
    let pad = (4 - (current % 4)) % 4;
    let offset = current
        .checked_add(pad)
        .ok_or_else(|| limit_err(path, extension, "BIN offset overflow"))?;
    let new_len = offset
        .checked_add(add)
        .ok_or_else(|| limit_err(path, extension, "BIN length overflow"))?;
    if new_len > limits.max_total_decoded_bytes {
        return Err(limit_err(
            path,
            extension,
            format!(
                "total BIN size {new_len} exceeds limit {}",
                limits.max_total_decoded_bytes
            ),
        ));
    }
    Ok((offset, new_len))
}

fn reserve_capped(buf: &mut Vec<u8>, needed: usize, cap: usize) {
    if needed > buf.capacity() {
        let target = buf.capacity().saturating_mul(2).max(needed).min(cap);
        buf.reserve_exact(target - buf.len());
    }
}

pub(crate) fn append_aligned(
    bin: &mut Vec<u8>,
    bytes: &[u8],
    limits: &GlbDecodeLimits,
    peak: &mut PeakTracker,
    path: &str,
    extension: &'static str,
) -> Result<usize, GlbNormalizeError> {
    let (offset, new_len) = checked_aligned_len(bin.len(), bytes.len(), limits, path, extension)?;
    let delta = new_len - bin.len();
    reserve_capped(bin, new_len, limits.max_total_decoded_bytes);
    bin.resize(offset, 0);
    bin.extend_from_slice(bytes);
    peak.add(delta);
    Ok(offset)
}

pub(crate) struct ExpandCtx<'a> {
    pub(crate) doc: &'a mut Value,
    pub(crate) bin: &'a mut Vec<u8>,
    pub(crate) limits: &'a GlbDecodeLimits,
    pub(crate) peak: &'a mut PeakTracker,
    pub(crate) path: &'a str,
    pub(crate) extension: &'static str,
}

impl ExpandCtx<'_> {
    /// Checks slot, view-length, alignment, and total-BIN budgets before reserving storage
    /// or invoking `convert` on any source element.
    pub(crate) fn emit_f32_accessor(
        &mut self,
        layout: &AccessorLayout,
        type_name: &'static str,
        include_bounds: bool,
        ctx: &str,
        mut convert: impl FnMut(&[u8], &mut [f32]) -> Result<(), GlbNormalizeError>,
    ) -> Result<usize, GlbNormalizeError> {
        let components = layout.components;
        if !(1..=4).contains(&components) {
            return Err(ext_err(
                self.path,
                self.extension,
                format!("{ctx}: unsupported float component count {components}"),
            ));
        }
        let expected = layout.count.checked_mul(components).ok_or_else(|| {
            limit_err(
                self.path,
                self.extension,
                format!("{ctx}: accessor element count overflow"),
            )
        })?;
        let byte_len = expected.checked_mul(4).ok_or_else(|| {
            limit_err(
                self.path,
                self.extension,
                format!("{ctx}: accessor byte length overflow"),
            )
        })?;
        check_view_len(byte_len, self.limits, self.path, self.extension, ctx)?;
        let (bv_offset, new_len) = checked_aligned_len(
            self.bin.len(),
            byte_len,
            self.limits,
            self.path,
            self.extension,
        )?;
        let bv_idx = self
            .doc
            .get("bufferViews")
            .and_then(Value::as_array)
            .ok_or_else(|| invalid_container(self.path, "missing bufferViews array"))?
            .len();
        if bv_idx >= self.limits.max_buffer_views {
            return Err(limit_err(
                self.path,
                self.extension,
                format!(
                    "{ctx}: bufferView count exceeds limit {}",
                    self.limits.max_buffer_views
                ),
            ));
        }
        let acc_idx = self
            .doc
            .get("accessors")
            .and_then(Value::as_array)
            .ok_or_else(|| invalid_container(self.path, "missing accessors array"))?
            .len();
        if acc_idx >= self.limits.max_accessors {
            return Err(limit_err(
                self.path,
                self.extension,
                format!(
                    "{ctx}: accessor count exceeds limit {}",
                    self.limits.max_accessors
                ),
            ));
        }

        let orig_len = self.bin.len();
        let delta = new_len - orig_len;
        reserve_capped(self.bin, new_len, self.limits.max_total_decoded_bytes);
        self.bin.resize(new_len, 0);
        self.peak.add(delta);

        let track_bounds = include_bounds && layout.count > 0;
        let mut min = [f32::INFINITY; 4];
        let mut max = [f32::NEG_INFINITY; 4];
        let mut elem = [0.0f32; 4];
        let (src, dst) = self.bin.split_at_mut(bv_offset);
        let (dst_chunks, _) = dst.as_chunks_mut::<4>();
        let err = 'write: {
            for (i, out) in dst_chunks.chunks_exact_mut(components).enumerate() {
                let src_off = layout.offset + i * layout.stride;
                if let Err(err) = convert(
                    &src[src_off..src_off + layout.elem_size],
                    &mut elem[..components],
                ) {
                    break 'write Some(err);
                }
                for (c, slot) in out.iter_mut().enumerate() {
                    let v = elem[c];
                    if !v.is_finite() {
                        break 'write Some(ext_err(
                            self.path,
                            self.extension,
                            format!("{ctx}: non-finite float output at element {i} component {c}"),
                        ));
                    }
                    *slot = v.to_le_bytes();
                    if track_bounds {
                        if v < min[c] {
                            min[c] = v;
                        }
                        if v > max[c] {
                            max[c] = v;
                        }
                    }
                }
            }
            None
        };
        if let Some(err) = err {
            self.bin.truncate(orig_len);
            self.peak.sub(delta);
            return Err(err);
        }

        let bv = serde_json::json!({
            "buffer": 0,
            "byteOffset": bv_offset,
            "byteLength": byte_len,
            "target": 34962,
        });
        let bvs = self
            .doc
            .get_mut("bufferViews")
            .and_then(Value::as_array_mut)
            .ok_or_else(|| invalid_container(self.path, "missing bufferViews array"))?;
        bvs.push(bv);

        let mut acc = serde_json::json!({
            "bufferView": bv_idx,
            "componentType": 5126,
            "count": layout.count,
            "type": type_name,
        });
        if track_bounds {
            acc["min"] = min[..components].iter().copied().map(Value::from).collect();
            acc["max"] = max[..components].iter().copied().map(Value::from).collect();
        }
        let accs = self
            .doc
            .get_mut("accessors")
            .and_then(Value::as_array_mut)
            .ok_or_else(|| invalid_container(self.path, "missing accessors array"))?;
        accs.push(acc);
        Ok(acc_idx)
    }
}

fn read_u32_le(bytes: &[u8], off: usize, path: &str) -> Result<u32, GlbNormalizeError> {
    let s = bytes
        .get(off..off + 4)
        .ok_or_else(|| invalid_container(path, "unexpected end of GLB container"))?;
    Ok(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

fn parse_glb<'a>(
    bytes: &'a [u8],
    path: &str,
    limits: &GlbDecodeLimits,
) -> Result<(Value, &'a [u8]), GlbNormalizeError> {
    if bytes.len() > limits.max_input_bytes {
        return Err(limit_err(
            path,
            "GLB",
            format!(
                "input size {} exceeds limit {}",
                bytes.len(),
                limits.max_input_bytes
            ),
        ));
    }
    if bytes.len() < 20 {
        return Err(invalid_container(
            path,
            "GLB smaller than 20-byte header + JSON chunk",
        ));
    }
    if read_u32_le(bytes, 0, path)? != GLB_MAGIC {
        return Err(invalid_container(path, "invalid GLB magic"));
    }
    let version = read_u32_le(bytes, 4, path)?;
    if version != GLB_VERSION {
        return Err(invalid_container(
            path,
            format!("unsupported GLB version {version} (expected 2)"),
        ));
    }
    let total_len = read_u32_le(bytes, 8, path)? as usize;
    if total_len != bytes.len() || total_len < 20 {
        return Err(invalid_container(
            path,
            format!(
                "declared GLB length {total_len} does not match byte length {}",
                bytes.len()
            ),
        ));
    }
    let json_len = read_u32_le(bytes, 12, path)? as usize;
    let json_type = read_u32_le(bytes, 16, path)?;
    if json_type != CHUNK_JSON {
        return Err(invalid_container(path, "first GLB chunk is not JSON"));
    }
    if !json_len.is_multiple_of(4) || json_len > limits.max_json_bytes {
        return Err(limit_err(
            path,
            "GLB",
            format!(
                "JSON chunk length {json_len} invalid or exceeds limit {}",
                limits.max_json_bytes
            ),
        ));
    }
    let json_end = 20usize
        .checked_add(json_len)
        .ok_or_else(|| invalid_container(path, "JSON chunk end overflow"))?;
    let json_bytes = bytes
        .get(20..json_end)
        .ok_or_else(|| invalid_container(path, "truncated JSON chunk"))?;
    let doc: Value = serde_json::from_slice(json_bytes)
        .map_err(|e| invalid_container(path, format!("invalid JSON chunk: {e}")))?;
    if !doc.is_object() {
        return Err(invalid_container(path, "JSON root must be an object"));
    }
    let mut bin: &'a [u8] = &[];
    let mut pos = json_end;
    if pos < total_len {
        let bin_hdr_end = pos
            .checked_add(8)
            .ok_or_else(|| invalid_container(path, "BIN header overflow"))?;
        if bin_hdr_end > total_len {
            return Err(invalid_container(path, "truncated BIN chunk header"));
        }
        let bin_len = read_u32_le(bytes, pos, path)? as usize;
        let bin_type = read_u32_le(bytes, pos + 4, path)?;
        if bin_type != CHUNK_BIN {
            return Err(invalid_container(path, "second GLB chunk is not BIN"));
        }
        if !bin_len.is_multiple_of(4) {
            return Err(invalid_container(
                path,
                "BIN chunk length not 4-byte aligned",
            ));
        }
        let bin_end = bin_hdr_end
            .checked_add(bin_len)
            .ok_or_else(|| invalid_container(path, "BIN chunk end overflow"))?;
        bin = bytes
            .get(bin_hdr_end..bin_end)
            .ok_or_else(|| invalid_container(path, "truncated BIN chunk"))?;
        pos = bin_end;
    }
    if pos != total_len {
        return Err(invalid_container(path, "unexpected trailing chunks in GLB"));
    }
    Ok((doc, bin))
}

fn check_embedded_bin_limits(
    doc: &Value,
    bin: &[u8],
    path: &str,
    limits: &GlbDecodeLimits,
) -> Result<(), GlbNormalizeError> {
    checked_aligned_len(0, bin.len(), limits, path, "GLB")?;
    let Some(bvs) = doc.get("bufferViews").and_then(Value::as_array) else {
        return Ok(());
    };
    for (bv_idx, bv) in bvs.iter().enumerate() {
        let ctx = format!("bufferViews[{bv_idx}]");
        let buf_idx = json_opt_usize(bv, "buffer", path, "GLB", &ctx)?.unwrap_or(0);
        if buf_idx != 0 {
            continue;
        }
        let byte_offset = json_opt_usize(bv, "byteOffset", path, "GLB", &ctx)?.unwrap_or(0);
        let byte_length = json_usize(bv, "byteLength", path, "GLB", &ctx)?;
        checked_slice(bin, byte_offset, byte_length, path, "GLB", &ctx)?;
        check_view_len(byte_length, limits, path, "GLB", &ctx)?;
    }
    Ok(())
}

fn read_string_list(doc: &Value, key: &str) -> Vec<String> {
    doc.get(key)
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn update_ext_list(doc: &mut Value, key: &str, remove: &[&str]) {
    let Some(arr) = doc.get_mut(key).and_then(Value::as_array_mut) else {
        return;
    };
    arr.retain(|v| v.as_str().is_none_or(|s| !remove.contains(&s)));
    if arr.is_empty()
        && let Some(obj) = doc.as_object_mut()
    {
        obj.remove(key);
    }
}

fn build_glb(
    doc: &Value,
    bin: &[u8],
    path: &str,
    limits: &GlbDecodeLimits,
) -> Result<Vec<u8>, GlbNormalizeError> {
    let mut json_bytes = serde_json::to_vec(doc)
        .map_err(|e| invalid_container(path, format!("JSON serialize failed: {e}")))?;
    while !json_bytes.len().is_multiple_of(4) {
        json_bytes.push(b' ');
    }
    if json_bytes.len() > limits.max_json_bytes {
        return Err(limit_err(
            path,
            "GLB",
            format!(
                "JSON chunk length {} exceeds limit {}",
                json_bytes.len(),
                limits.max_json_bytes
            ),
        ));
    }
    let bin_pad = (4 - (bin.len() % 4)) % 4;
    let bin_chunk_len = bin
        .len()
        .checked_add(bin_pad)
        .ok_or_else(|| invalid_container(path, "BIN chunk padded length overflow"))?;
    let bin_section = if bin.is_empty() {
        0usize
    } else {
        8usize
            .checked_add(bin_chunk_len)
            .ok_or_else(|| invalid_container(path, "BIN section length overflow"))?
    };
    let total = 20usize
        .checked_add(json_bytes.len())
        .and_then(|n| n.checked_add(bin_section))
        .ok_or_else(|| invalid_container(path, "GLB length overflow"))?;
    let total_u32 =
        u32::try_from(total).map_err(|_| invalid_container(path, "GLB length exceeds u32::MAX"))?;
    let json_len_u32 = u32::try_from(json_bytes.len())
        .map_err(|_| invalid_container(path, "JSON chunk length exceeds u32::MAX"))?;

    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&GLB_MAGIC.to_le_bytes());
    out.extend_from_slice(&GLB_VERSION.to_le_bytes());
    out.extend_from_slice(&total_u32.to_le_bytes());
    out.extend_from_slice(&json_len_u32.to_le_bytes());
    out.extend_from_slice(&CHUNK_JSON.to_le_bytes());
    out.extend_from_slice(&json_bytes);
    if !bin.is_empty() {
        let bin_len_u32 = u32::try_from(bin_chunk_len)
            .map_err(|_| invalid_container(path, "BIN chunk length exceeds u32::MAX"))?;
        out.extend_from_slice(&bin_len_u32.to_le_bytes());
        out.extend_from_slice(&CHUNK_BIN.to_le_bytes());
        out.extend_from_slice(bin);
        out.resize(out.len() + bin_pad, 0);
    }
    Ok(out)
}

/// Validated terrain-array context scoped to one world directory and generation digest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerrainArrayGlbContext {
    /// Asset-root-relative directory containing `terrain-arrays.json` (empty for root world).
    pub world_dir: PathBuf,
    /// Validated generation digest from `terrain-arrays.json`.
    pub generation: String,
    /// Asset-root-relative paths of superseded terrain PNG sheets from `slots[].sourcePath`.
    pub superseded_paths: HashSet<PathBuf>,
}

fn lex_normalize_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            c => out.push(c.as_os_str()),
        }
    }
    out
}

impl TerrainArrayGlbContext {
    /// Builds a validated context from a parsed [`TerrainArraysDescriptor`].
    pub fn from_descriptor(world_dir: impl Into<PathBuf>, desc: &TerrainArraysDescriptor) -> Self {
        let dir = lex_normalize_path(&world_dir.into());
        let superseded_paths = desc
            .slots
            .iter()
            .map(|s| lex_normalize_path(&dir.join(&s.source_path)))
            .collect();
        Self {
            world_dir: dir,
            generation: desc.generation.clone(),
            superseded_paths,
        }
    }

    fn matches_glb(&self, glb_path: &Path) -> bool {
        let norm = lex_normalize_path(glb_path);
        self.world_dir.as_os_str().is_empty() || norm.starts_with(&self.world_dir)
    }

    fn supersedes_uri(&self, glb_path: &Path, uri: &str) -> bool {
        if uri.starts_with("data:") || uri.starts_with("blob:") || uri.contains("://") {
            return false;
        }
        let clean = uri.split(['?', '#']).next().unwrap_or(uri);
        let parent = glb_path.parent().unwrap_or_else(|| Path::new(""));
        let resolved = lex_normalize_path(&parent.join(clean));
        self.superseded_paths.contains(&resolved)
    }
}

fn visit_material_tex_slots(
    mat: &mut Value,
    mut f: impl FnMut(&mut serde_json::Map<String, Value>),
) {
    let Some(obj) = mat.as_object_mut() else {
        return;
    };
    if let Some(pbr) = obj
        .get_mut("pbrMetallicRoughness")
        .and_then(Value::as_object_mut)
    {
        for key in ["baseColorTexture", "metallicRoughnessTexture"] {
            if let Some(slot) = pbr.get_mut(key).and_then(Value::as_object_mut) {
                f(slot);
            }
        }
    }
    for key in ["normalTexture", "occlusionTexture", "emissiveTexture"] {
        if let Some(slot) = obj.get_mut(key).and_then(Value::as_object_mut) {
            f(slot);
        }
    }
    if let Some(exts) = obj.get_mut("extensions").and_then(Value::as_object_mut) {
        for ext_val in exts.values_mut() {
            if let Some(ext_obj) = ext_val.as_object_mut() {
                for val in ext_obj.values_mut() {
                    if let Some(slot) = val.as_object_mut()
                        && slot.get("index").and_then(Value::as_u64).is_some()
                    {
                        f(slot);
                    }
                }
            }
        }
    }
}

fn is_superseded_tex(
    doc: &Value,
    tex_idx: usize,
    glb_path: &Path,
    ctx: &TerrainArrayGlbContext,
) -> bool {
    let Some(src) = doc
        .get("textures")
        .and_then(Value::as_array)
        .and_then(|arr| arr.get(tex_idx))
        .and_then(|t| t.get("source"))
        .and_then(Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
    else {
        return false;
    };
    doc.get("images")
        .and_then(Value::as_array)
        .and_then(|arr| arr.get(src))
        .and_then(|img| img.get("uri"))
        .and_then(Value::as_str)
        .is_some_and(|uri| ctx.supersedes_uri(glb_path, uri))
}

fn forward_terrain_sky_edge_to_color(doc: &mut Value) -> bool {
    let is_terrain_mat: Vec<bool> = doc
        .get("materials")
        .and_then(Value::as_array)
        .map(|mats| {
            mats.iter()
                .map(|m| m.get("name").and_then(Value::as_str) == Some("world_voxel_terrain_pbr"))
                .collect()
        })
        .unwrap_or_default();
    if !is_terrain_mat.iter().any(|&b| b) {
        return false;
    }
    let mut changed = false;
    if let Some(meshes) = doc.get_mut("meshes").and_then(Value::as_array_mut) {
        for mesh in meshes {
            if let Some(prims) = mesh.get_mut("primitives").and_then(Value::as_array_mut) {
                for prim in prims {
                    let is_terrain = prim
                        .get("material")
                        .and_then(Value::as_u64)
                        .and_then(|i| usize::try_from(i).ok())
                        .and_then(|i| is_terrain_mat.get(i))
                        .copied()
                        .unwrap_or(false);
                    if !is_terrain {
                        continue;
                    }
                    if let Some(attrs) = prim.get_mut("attributes").and_then(Value::as_object_mut)
                        && !attrs.contains_key("COLOR_0")
                        && let Some(sky_edge) = attrs.get("_SKY_EDGE").cloned()
                    {
                        // Reuse `_SKY_EDGE` (VEC4 U8 norm) as `COLOR_0` with zero buffer copies.
                        attrs.insert("COLOR_0".to_owned(), sky_edge);
                        changed = true;
                    }
                }
            }
        }
    }
    changed
}

fn strip_superseded_terrain_slots(
    doc: &mut Value,
    glb_path: &Path,
    ctx: &TerrainArrayGlbContext,
) -> bool {
    if !ctx.matches_glb(glb_path) {
        return false;
    }
    let snapshot = doc.clone();
    let mut removed_any = false;
    if let Some(mats) = doc.get_mut("materials").and_then(Value::as_array_mut) {
        for mat in mats.iter_mut() {
            let extras = mat.get("extras");
            let has_ta = extras.and_then(|e| e.get("ashfoxTerrainArray")).is_some();
            let has_sc = extras.and_then(|e| e.get("ashfoxScatterGrid")).is_some();
            let is_terrain = match mat.get("name").and_then(Value::as_str) {
                Some("world_voxel_terrain_pbr") => has_ta,
                Some("world_leaf_block") => true,
                Some("world_scatter" | "world_scatter_emissive") => has_ta || has_sc,
                _ => false,
            };
            if !is_terrain {
                continue;
            }
            if let Some(pbr) = mat
                .get_mut("pbrMetallicRoughness")
                .and_then(Value::as_object_mut)
            {
                for key in ["baseColorTexture", "metallicRoughnessTexture"] {
                    let drop = pbr
                        .get(key)
                        .and_then(|s| s.get("index"))
                        .and_then(Value::as_u64)
                        .and_then(|v| usize::try_from(v).ok())
                        .is_some_and(|ti| is_superseded_tex(&snapshot, ti, glb_path, ctx));
                    if drop {
                        pbr.remove(key);
                        removed_any = true;
                    }
                }
            }
            if let Some(obj) = mat.as_object_mut() {
                for key in ["normalTexture", "occlusionTexture", "emissiveTexture"] {
                    let drop = obj
                        .get(key)
                        .and_then(|s| s.get("index"))
                        .and_then(Value::as_u64)
                        .and_then(|v| usize::try_from(v).ok())
                        .is_some_and(|ti| is_superseded_tex(&snapshot, ti, glb_path, ctx));
                    if drop {
                        obj.remove(key);
                        removed_any = true;
                    }
                }
            }
        }
    }
    if !removed_any {
        return false;
    }
    // Collect surviving texture indices.
    let mut used_tex = HashSet::new();
    if let Some(mats) = doc.get_mut("materials").and_then(Value::as_array_mut) {
        for mat in mats.iter_mut() {
            visit_material_tex_slots(mat, |slot| {
                if let Some(idx) = slot
                    .get("index")
                    .and_then(Value::as_u64)
                    .and_then(|v| usize::try_from(v).ok())
                {
                    used_tex.insert(idx);
                }
            });
        }
    }
    // Compact textures and collect surviving image indices.
    let mut tex_remap: Vec<Option<usize>> = Vec::new();
    let mut used_img = HashSet::new();
    if let Some(texs) = doc.get_mut("textures").and_then(Value::as_array_mut) {
        let orig = std::mem::take(texs);
        tex_remap.resize(orig.len(), None);
        for (old_i, tex) in orig.into_iter().enumerate() {
            if used_tex.contains(&old_i) {
                if let Some(src) = tex
                    .get("source")
                    .and_then(Value::as_u64)
                    .and_then(|v| usize::try_from(v).ok())
                {
                    used_img.insert(src);
                }
                tex_remap[old_i] = Some(texs.len());
                texs.push(tex);
            }
        }
    }
    // Compact images.
    let mut img_remap: Vec<Option<usize>> = Vec::new();
    if let Some(imgs) = doc.get_mut("images").and_then(Value::as_array_mut) {
        let orig = std::mem::take(imgs);
        img_remap.resize(orig.len(), None);
        for (old_i, img) in orig.into_iter().enumerate() {
            if used_img.contains(&old_i) {
                img_remap[old_i] = Some(imgs.len());
                imgs.push(img);
            }
        }
    }
    // Remap surviving texture.source -> new image index.
    if let Some(texs) = doc.get_mut("textures").and_then(Value::as_array_mut) {
        for tex in texs.iter_mut() {
            if let Some(src) = tex
                .get("source")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                && let Some(Some(new_src)) = img_remap.get(src)
            {
                tex["source"] = Value::from(*new_src);
            }
        }
    }
    // Remap surviving material texture slot indices.
    if let Some(mats) = doc.get_mut("materials").and_then(Value::as_array_mut) {
        for mat in mats.iter_mut() {
            visit_material_tex_slots(mat, |slot| {
                if let Some(old_i) = slot
                    .get("index")
                    .and_then(Value::as_u64)
                    .and_then(|v| usize::try_from(v).ok())
                    && let Some(Some(new_i)) = tex_remap.get(old_i)
                {
                    slot.insert("index".to_owned(), Value::from(*new_i));
                }
            });
        }
    }
    true
}

/// Validates and normalizes an original Ashfox GLB into stock Bevy 0.20.1-compatible GLB bytes.
///
/// Plain GLBs without meshopt compression, Bevy-incompatible quantized vertex attributes,
/// or unmapped `KHR_texture_transform` slots pass through unchanged.
pub fn normalize_glb(
    bytes: &[u8],
    path: &str,
    limits: &GlbDecodeLimits,
) -> Result<GlbNormalizeStats, GlbNormalizeError> {
    normalize_glb_with_terrain(bytes, path, limits, None)
}

/// Validates and normalizes an Ashfox GLB, optionally stripping terrain slots superseded by
/// a validated [`TerrainArrayGlbContext`].
pub fn normalize_glb_with_terrain(
    bytes: &[u8],
    path: &str,
    limits: &GlbDecodeLimits,
    terrain_ctx: Option<&TerrainArrayGlbContext>,
) -> Result<GlbNormalizeStats, GlbNormalizeError> {
    let start = Instant::now();
    let mut peak = PeakTracker::default();
    let (mut doc, orig_bin) = parse_glb(bytes, path, limits)?;

    let bv_count = doc
        .get("bufferViews")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let acc_count = doc
        .get("accessors")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    if bv_count > limits.max_buffer_views {
        return Err(limit_err(
            path,
            "GLB",
            format!(
                "bufferView count {bv_count} exceeds limit {}",
                limits.max_buffer_views
            ),
        ));
    }
    if acc_count > limits.max_accessors {
        return Err(limit_err(
            path,
            "GLB",
            format!(
                "accessor count {acc_count} exceeds limit {}",
                limits.max_accessors
            ),
        ));
    }

    let extensions_used = read_string_list(&doc, "extensionsUsed");
    let extensions_required = read_string_list(&doc, "extensionsRequired");
    for ext in &extensions_required {
        if ext != EXT_MESHOPT
            && ext != EXT_QUANTIZATION
            && ext != EXT_GPU_INSTANCING
            && !BEVY_SUPPORTED_REQUIRED_EXTS.contains(&ext.as_str())
        {
            return Err(GlbNormalizeError::UnsupportedRequiredExtension {
                path: path.to_owned(),
                extension: ext.clone(),
            });
        }
    }

    let has_meshopt = mesh::has_meshopt_views(&doc);
    let needs_dequant = mesh::needs_vertex_dequantization(&doc);
    let needs_uv_bake = material::needs_uv_bake(&doc, path)?;
    let has_instancing = instances::has_gpu_instancing(&doc);
    let stripped_terrain = terrain_ctx
        .is_some_and(|ctx| strip_superseded_terrain_slots(&mut doc, Path::new(path), ctx));
    let forwarded_sky_edge = forward_terrain_sky_edge_to_color(&mut doc);
    let strip_meshopt_decl = extensions_used.iter().any(|e| e == EXT_MESHOPT)
        || extensions_required.iter().any(|e| e == EXT_MESHOPT);
    let strip_quant_decl = extensions_used.iter().any(|e| e == EXT_QUANTIZATION)
        || extensions_required.iter().any(|e| e == EXT_QUANTIZATION);
    let strip_inst_decl = extensions_used.iter().any(|e| e == EXT_GPU_INSTANCING)
        || extensions_required.iter().any(|e| e == EXT_GPU_INSTANCING);

    if !has_meshopt {
        check_embedded_bin_limits(&doc, orig_bin, path, limits)?;
    }

    if !has_meshopt
        && !needs_dequant
        && !needs_uv_bake
        && !has_instancing
        && !stripped_terrain
        && !forwarded_sky_edge
        && !strip_meshopt_decl
        && !strip_quant_decl
        && !strip_inst_decl
    {
        mesh::validate_primitive_indices(&doc, orig_bin, path)?;
        return Ok(GlbNormalizeStats {
            bytes: bytes.to_vec(),
            modified: false,
            decode_time: start.elapsed(),
            peak_bytes: bytes.len(),
            extensions_used,
            extensions_required,
            decompressed_views: 0,
            dequantized_accessors: 0,
            baked_uv_channels: 0,
        });
    }

    let (mut bin, decompressed_views) = if has_meshopt {
        mesh::decompress_views(&mut doc, orig_bin, path, limits, &mut peak)?
    } else {
        peak.add(orig_bin.len());
        (orig_bin.to_vec(), 0)
    };

    let dequantized_accessors =
        mesh::dequantize_vertex_attributes(&mut doc, &mut bin, path, limits, &mut peak)?;
    mesh::validate_primitive_indices(&doc, &bin, path)?;
    let (baked_uv_channels, any_remaining_tx) =
        material::normalize_material_uv_transforms(&mut doc, &mut bin, path, limits, &mut peak)?;
    if has_instancing {
        instances::expand_gpu_instancing(&mut doc, &bin, path, limits, &mut peak)?;
    }

    let mut remove_exts: Vec<&str> = vec![EXT_MESHOPT, EXT_QUANTIZATION];
    if !any_remaining_tx {
        remove_exts.push(EXT_TEX_TRANSFORM);
    }
    if !instances::has_gpu_instancing(&doc) {
        remove_exts.push(EXT_GPU_INSTANCING);
    }
    update_ext_list(&mut doc, "extensionsUsed", &remove_exts);
    update_ext_list(&mut doc, "extensionsRequired", &remove_exts);

    if !bin.is_empty()
        && let Some(bufs) = doc.get_mut("buffers").and_then(Value::as_array_mut)
        && let Some(b0) = bufs.first_mut()
    {
        let (padded_len, _) = checked_aligned_len(bin.len(), 0, limits, path, "GLB")?;
        b0["byteLength"] = Value::from(padded_len);
    }

    let out_bytes = build_glb(&doc, &bin, path, limits)?;
    peak.add(out_bytes.len());
    let peak_bytes = peak.peak();
    Ok(GlbNormalizeStats {
        bytes: out_bytes,
        modified: true,
        decode_time: start.elapsed(),
        peak_bytes,
        extensions_used,
        extensions_required,
        decompressed_views,
        dequantized_accessors,
        baked_uv_channels,
    })
}

/// Asynchronous [`ErasedAssetReader`] wrapper normalizing `.glb` reads before `bevy_gltf`.
pub struct AshfoxGlbAssetReader {
    inner: Box<dyn ErasedAssetReader>,
    limits: GlbDecodeLimits,
    terrain_ctx: Option<Arc<TerrainArrayGlbContext>>,
}

impl AshfoxGlbAssetReader {
    /// Wraps an existing erased asset reader with bounded GLB normalization.
    pub fn new(inner: Box<dyn ErasedAssetReader>, limits: GlbDecodeLimits) -> Self {
        Self {
            inner,
            limits,
            terrain_ctx: None,
        }
    }

    /// Wraps an existing erased asset reader with an explicit validated terrain-array context.
    pub fn new_with_terrain(
        inner: Box<dyn ErasedAssetReader>,
        limits: GlbDecodeLimits,
        terrain_ctx: Arc<TerrainArrayGlbContext>,
    ) -> Self {
        Self {
            inner,
            limits,
            terrain_ctx: Some(terrain_ctx),
        }
    }

    fn is_glb(path: &Path) -> bool {
        path.extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("glb"))
    }
}

fn io_limit_err(path: &str, reason: impl Into<String>) -> AssetReaderError {
    AssetReaderError::Io(Arc::new(std::io::Error::new(
        ErrorKind::InvalidData,
        limit_err(path, "GLB", reason),
    )))
}

async fn read_bounded(
    reader: &mut (dyn Reader + '_),
    path: &str,
    limits: &GlbDecodeLimits,
) -> Result<Vec<u8>, AssetReaderError> {
    let cap = limits.max_input_bytes;
    let scratch_len = cap
        .checked_add(1)
        .map_or(READ_CHUNK_BYTES, |n| n.min(READ_CHUNK_BYTES));
    let mut raw = Vec::new();
    let mut scratch = vec![0u8; scratch_len];
    loop {
        let remaining = cap
            .checked_sub(raw.len())
            .ok_or_else(|| io_limit_err(path, format!("input size exceeds limit {cap}")))?;
        let want = remaining
            .checked_add(1)
            .unwrap_or(remaining)
            .min(scratch.len());
        match reader.read(&mut scratch[..want]).await {
            Ok(0) => return Ok(raw),
            Ok(n) => {
                if n > remaining {
                    return Err(io_limit_err(
                        path,
                        format!("input size exceeds limit {cap}"),
                    ));
                }
                let new_len = raw
                    .len()
                    .checked_add(n)
                    .ok_or_else(|| io_limit_err(path, "input length overflow"))?;
                reserve_capped(&mut raw, new_len, cap);
                raw.extend_from_slice(&scratch[..n]);
            }
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(err) => return Err(AssetReaderError::Io(Arc::new(err))),
        }
    }
}

impl ErasedAssetReader for AshfoxGlbAssetReader {
    fn read<'a>(
        &'a self,
        path: &'a Path,
    ) -> BoxedFuture<'a, Result<Box<dyn Reader + 'a>, AssetReaderError>> {
        if !Self::is_glb(path) {
            return self.inner.read(path);
        }
        let limits = self.limits;
        let terrain_ctx = self.terrain_ctx.clone();
        Box::pin(async move {
            let mut reader = self.inner.read(path).await?;
            let label = path.to_string_lossy();
            let raw = read_bounded(&mut *reader, &label, &limits).await?;
            let normalized = normalize_glb_with_terrain(
                &raw,
                &label,
                &limits,
                terrain_ctx.as_deref(),
            )
            .map_err(|err| {
                AssetReaderError::Io(Arc::new(std::io::Error::new(ErrorKind::InvalidData, err)))
            })?;
            Ok(Box::new(VecReader::new(normalized.bytes)) as Box<dyn Reader>)
        })
    }

    fn read_meta<'a>(
        &'a self,
        path: &'a Path,
    ) -> BoxedFuture<'a, Result<Box<dyn Reader + 'a>, AssetReaderError>> {
        self.inner.read_meta(path)
    }

    fn read_directory<'a>(
        &'a self,
        path: &'a Path,
    ) -> BoxedFuture<'a, Result<Box<PathStream>, AssetReaderError>> {
        self.inner.read_directory(path)
    }

    fn is_directory<'a>(
        &'a self,
        path: &'a Path,
    ) -> BoxedFuture<'a, Result<bool, AssetReaderError>> {
        self.inner.is_directory(path)
    }

    fn read_meta_bytes<'a>(
        &'a self,
        path: &'a Path,
    ) -> BoxedFuture<'a, Result<Vec<u8>, AssetReaderError>> {
        self.inner.read_meta_bytes(path)
    }
}

/// Wraps an [`AssetSourceBuilder`] with an explicit validated [`TerrainArrayGlbContext`].
pub fn ashfox_glb_source_with_terrain(
    mut base: AssetSourceBuilder,
    limits: GlbDecodeLimits,
    terrain_ctx: Arc<TerrainArrayGlbContext>,
) -> AssetSourceBuilder {
    let mut inner_reader = base.reader;
    let ctx_r = terrain_ctx.clone();
    base.reader = Box::new(move || {
        Box::new(AshfoxGlbAssetReader::new_with_terrain(
            inner_reader(),
            limits,
            ctx_r.clone(),
        ))
    });
    if let Some(mut inner_processed) = base.processed_reader.take() {
        let ctx_p = terrain_ctx;
        base.processed_reader = Some(Box::new(move || {
            Box::new(AshfoxGlbAssetReader::new_with_terrain(
                inner_processed(),
                limits,
                ctx_p.clone(),
            ))
        }));
    }
    base
}

/// Wraps an [`AssetSourceBuilder`] so `.glb` reads normalize asynchronously before `AssetLoader`.
///
/// Preserves writers, watchers, source identity, relative asset resolution, and non-GLB reads.
pub fn ashfox_glb_source(
    mut base: AssetSourceBuilder,
    limits: GlbDecodeLimits,
) -> AssetSourceBuilder {
    let mut inner_reader = base.reader;
    base.reader = Box::new(move || Box::new(AshfoxGlbAssetReader::new(inner_reader(), limits)));
    if let Some(mut inner_processed) = base.processed_reader.take() {
        base.processed_reader = Some(Box::new(move || {
            Box::new(AshfoxGlbAssetReader::new(inner_processed(), limits))
        }));
    }
    base
}

/// Registers the Ashfox normalizing GLB client asset source on `app` with an explicit
/// validated [`TerrainArrayGlbContext`].
pub fn register_ashfox_glb_source_with_terrain(
    app: &mut App,
    source_id: impl Into<AssetSourceId<'static>>,
    asset_root: impl AsRef<Path>,
    limits: GlbDecodeLimits,
    terrain_ctx: Arc<TerrainArrayGlbContext>,
) {
    let root = asset_root.as_ref().to_string_lossy();
    let source = ashfox_glb_source_with_terrain(
        AssetSourceBuilder::platform_default(&root, None),
        limits,
        terrain_ctx,
    );
    app.register_asset_source(source_id, source);
}

/// Registers the Ashfox normalizing GLB client asset source on `app`.
///
/// Must be called by the host before adding `AssetPlugin` (or `DefaultPlugins`).
pub fn register_ashfox_glb_source(
    app: &mut App,
    source_id: impl Into<AssetSourceId<'static>>,
    asset_root: impl AsRef<Path>,
    limits: GlbDecodeLimits,
) {
    let root = asset_root.as_ref().to_string_lossy();
    let source = ashfox_glb_source(AssetSourceBuilder::platform_default(&root, None), limits);
    app.register_asset_source(source_id, source);
}
