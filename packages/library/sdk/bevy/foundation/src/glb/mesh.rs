//! `EXT_meshopt_compression` decoding, `KHR_mesh_quantization` resolution, and index checks.

use super::{
    EXT_MESHOPT, EXT_QUANTIZATION, ExpandCtx, GlbDecodeLimits, GlbNormalizeError, PeakTracker,
    accessor_layout, append_aligned, check_view_len, checked_aligned_len, checked_slice, ext_err,
    invalid_container, json_opt_usize, json_usize, limit_err,
};
use serde_json::Value;
use std::collections::{HashMap, hash_map::Entry};

fn attr_needs_dequant(semantic: &str, acc: &Value) -> bool {
    let Some(ct) = acc.get("componentType").and_then(Value::as_u64) else {
        return false;
    };
    if ct == 5126 {
        return false;
    }
    let norm = acc
        .get("normalized")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if semantic == "POSITION" || semantic == "NORMAL" || semantic == "TANGENT" {
        return true;
    }
    if semantic.starts_with("TEXCOORD_") || semantic == "COLOR_0" || semantic == "WEIGHTS_0" {
        return !(norm && matches!(ct, 5121 | 5123));
    }
    false
}

pub(super) fn with_meshes<T>(
    doc: &mut Value,
    visit: impl FnOnce(&mut Value, &mut [Value]) -> T,
) -> T {
    let Some(meshes) = doc.get_mut("meshes").and_then(Value::as_array_mut) else {
        return visit(doc, &mut []);
    };
    let mut meshes = std::mem::take(meshes);
    let result = visit(doc, &mut meshes);
    doc["meshes"] = Value::Array(meshes);
    result
}

pub(super) fn primitives_mut(
    meshes: &mut [Value],
) -> impl Iterator<Item = (usize, usize, &mut Value)> {
    meshes.iter_mut().enumerate().flat_map(|(mi, mesh)| {
        mesh.get_mut("primitives")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
            .enumerate()
            .map(move |(pi, prim)| (mi, pi, prim))
    })
}

fn vertex_attributes(prim: &mut Value) -> impl Iterator<Item = (bool, &str, &mut Value, usize)> {
    let mut base = None;
    let mut targets = None;
    for (field, value) in prim.as_object_mut().into_iter().flatten() {
        match field.as_str() {
            "attributes" => base = Some(value),
            "targets" => targets = value.as_array_mut(),
            _ => {}
        }
    }
    base.into_iter()
        .map(|attrs| (false, attrs))
        .chain(targets.into_iter().flatten().map(|attrs| (true, attrs)))
        .filter_map(|(morph, attrs)| Some((morph, attrs.as_object_mut()?)))
        .flat_map(|(morph, attrs)| {
            attrs.iter_mut().filter_map(move |(semantic, index)| {
                let i = index.as_u64()? as usize;
                Some((morph, semantic.as_str(), index, i))
            })
        })
}

pub(crate) fn needs_vertex_dequantization(doc: &mut Value) -> bool {
    with_meshes(doc, |doc, meshes| {
        primitives_mut(meshes)
            .flat_map(|(_, _, prim)| vertex_attributes(prim))
            .any(|(_, sem, _, idx)| {
                doc["accessors"]
                    .get(idx)
                    .is_some_and(|acc| attr_needs_dequant(sem, acc))
            })
    })
}

struct ViewOutput<'a> {
    bin: &'a mut Vec<u8>,
    limits: &'a GlbDecodeLimits,
    peak: &'a mut PeakTracker,
}

fn decode_meshopt_view(
    mo: &Value,
    expected_byte_len: usize,
    orig_bin: &[u8],
    path: &str,
    output: &mut ViewOutput<'_>,
    ctx: &str,
) -> Result<usize, GlbNormalizeError> {
    let src_buf = json_usize(mo, "buffer", path, EXT_MESHOPT, ctx)?;
    if src_buf != 0 {
        return Err(ext_err(
            path,
            EXT_MESHOPT,
            format!("{ctx}: compressed source buffer[{src_buf}] is not embedded BIN buffer 0"),
        ));
    }
    let count = json_usize(mo, "count", path, EXT_MESHOPT, ctx)?;
    let byte_stride = json_usize(mo, "byteStride", path, EXT_MESHOPT, ctx)?;
    let byte_offset = json_opt_usize(mo, "byteOffset", path, EXT_MESHOPT, ctx)?.unwrap_or(0);
    let byte_length = json_usize(mo, "byteLength", path, EXT_MESHOPT, ctx)?;
    let mode = mo
        .get("mode")
        .and_then(Value::as_str)
        .ok_or_else(|| ext_err(path, EXT_MESHOPT, format!("{ctx}: missing 'mode'")))?;
    let filter = mo.get("filter").and_then(Value::as_str).unwrap_or("NONE");

    if count == 0 {
        return Err(ext_err(
            path,
            EXT_MESHOPT,
            format!("{ctx}: count must be > 0"),
        ));
    }
    match mode {
        "ATTRIBUTES" => {
            if byte_stride == 0 || byte_stride > 256 || !byte_stride.is_multiple_of(4) {
                return Err(ext_err(
                    path,
                    EXT_MESHOPT,
                    format!("{ctx}: invalid ATTRIBUTES byteStride {byte_stride}"),
                ));
            }
            match filter {
                "NONE" | "EXPONENTIAL" => {}
                "OCTAHEDRAL" if byte_stride == 4 || byte_stride == 8 => {}
                "QUATERNION" if byte_stride == 8 => {}
                other => {
                    return Err(ext_err(
                        path,
                        EXT_MESHOPT,
                        format!(
                            "{ctx}: invalid ATTRIBUTES filter '{other}' for byteStride {byte_stride}"
                        ),
                    ));
                }
            }
        }
        "TRIANGLES" | "INDICES" => {
            if (byte_stride != 2 && byte_stride != 4) || filter != "NONE" {
                return Err(ext_err(
                    path,
                    EXT_MESHOPT,
                    format!("{ctx}: invalid {mode} layout (stride={byte_stride}, filter={filter})"),
                ));
            }
            if mode == "TRIANGLES" && !count.is_multiple_of(3) {
                return Err(ext_err(
                    path,
                    EXT_MESHOPT,
                    format!("{ctx}: TRIANGLES count {count} is not a multiple of 3"),
                ));
            }
        }
        other => {
            return Err(ext_err(
                path,
                EXT_MESHOPT,
                format!("{ctx}: unsupported mode '{other}'"),
            ));
        }
    }

    let decoded_len = count
        .checked_mul(byte_stride)
        .ok_or_else(|| limit_err(path, EXT_MESHOPT, format!("{ctx}: decoded size overflow")))?;
    check_view_len(decoded_len, output.limits, path, EXT_MESHOPT, ctx)?;
    if expected_byte_len != decoded_len {
        return Err(ext_err(
            path,
            EXT_MESHOPT,
            format!(
                "{ctx}: bufferView.byteLength {expected_byte_len} != count*stride {decoded_len}"
            ),
        ));
    }
    let (offset, new_len) = checked_aligned_len(
        output.bin.len(),
        decoded_len,
        output.limits,
        path,
        EXT_MESHOPT,
    )?;

    let src = checked_slice(orig_bin, byte_offset, byte_length, path, EXT_MESHOPT, ctx)?;
    super::reserve_capped(output.bin, new_len, output.limits.max_total_decoded_bytes);
    output.peak.add(new_len - output.bin.len());
    output.bin.resize(new_len, 0);
    let out = &mut output.bin[offset..];
    match mode {
        "ATTRIBUTES" => {
            meshoptimizer::decode_vertex_buffer(out, count, byte_stride, src, src.len()).map_err(
                |e| {
                    ext_err(
                        path,
                        EXT_MESHOPT,
                        format!("{ctx}: vertex decode failed: {e}"),
                    )
                },
            )?;
            match filter {
                "NONE" => {}
                "OCTAHEDRAL" => {
                    meshoptimizer::decode_filter_oct(out, count, byte_stride).map_err(|e| {
                        ext_err(
                            path,
                            EXT_MESHOPT,
                            format!("{ctx}: octahedral filter failed: {e}"),
                        )
                    })?
                }
                "QUATERNION" => meshoptimizer::decode_filter_quat(out, count, byte_stride)
                    .map_err(|e| {
                        ext_err(
                            path,
                            EXT_MESHOPT,
                            format!("{ctx}: quaternion filter failed: {e}"),
                        )
                    })?,
                "EXPONENTIAL" => meshoptimizer::decode_filter_exp(out, count, byte_stride)
                    .map_err(|e| {
                        ext_err(
                            path,
                            EXT_MESHOPT,
                            format!("{ctx}: exponential filter failed: {e}"),
                        )
                    })?,
                _ => unreachable!(),
            }
        }
        "TRIANGLES" | "INDICES" => {
            output.peak.add(decoded_len);
            let result = if byte_stride == 2 {
                decode_indices(out, src, mode, u16::to_le_bytes)
            } else {
                decode_indices(out, src, mode, u32::to_le_bytes)
            };
            output.peak.sub(decoded_len);
            result.map_err(|e| {
                ext_err(
                    path,
                    EXT_MESHOPT,
                    format!("{ctx}: index decode failed: {e}"),
                )
            })?;
        }
        _ => unreachable!(),
    }
    Ok(offset)
}

fn decode_indices<T: meshoptimizer::IndexType, const N: usize>(
    out: &mut [u8],
    src: &[u8],
    mode: &str,
    to_bytes: impl Fn(T) -> [u8; N],
) -> meshoptimizer::Result<()> {
    let (slots, _) = out.as_chunks_mut::<N>();
    let count = slots.len();
    let mut indices = vec![T::default(); count];
    if mode == "TRIANGLES" {
        meshoptimizer::decode_index_buffer(&mut indices, count, src, src.len())?;
    } else {
        meshoptimizer::decode_index_sequence(&mut indices, count, src, src.len())?;
    }
    for (dst, idx) in slots.iter_mut().zip(indices) {
        *dst = to_bytes(idx);
    }
    Ok(())
}

/// Decompresses all `EXT_meshopt_compression` bufferViews into a fresh 4-byte-aligned BIN buffer.
pub(crate) fn decompress_views(
    doc: &mut Value,
    orig_bin: &[u8],
    path: &str,
    limits: &GlbDecodeLimits,
    peak: &mut PeakTracker,
) -> Result<(Vec<u8>, usize), GlbNormalizeError> {
    let mut new_bin = Vec::new();
    let mut decompressed = 0usize;

    // Preserve external URI buffers (if any) and remap indices; drop fallback/placeholder buffers.
    let mut buffer_remap: HashMap<usize, usize> = HashMap::new();
    buffer_remap.insert(0, 0);
    let mut kept_buffers = Vec::new();
    if let Some(buffers) = doc.get("buffers").and_then(Value::as_array) {
        if let Some(b0) = buffers.first() {
            kept_buffers.push(b0.clone());
        }
        for (i, buf) in buffers.iter().enumerate().skip(1) {
            if buf.get("uri").is_some() {
                buffer_remap.insert(i, kept_buffers.len());
                kept_buffers.push(buf.clone());
            }
        }
    }

    for (bv_idx, bv) in doc
        .get_mut("bufferViews")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
        .enumerate()
    {
        let ctx = format!("bufferViews[{bv_idx}]");
        let buf_idx = json_opt_usize(bv, "buffer", path, EXT_MESHOPT, &ctx)?.unwrap_or(0);
        let byte_offset = json_opt_usize(bv, "byteOffset", path, EXT_MESHOPT, &ctx)?.unwrap_or(0);
        let byte_length = json_usize(bv, "byteLength", path, EXT_MESHOPT, &ctx)?;
        let new_off = if let Some(mo) = bv["extensions"].get(EXT_MESHOPT) {
            let mut output = ViewOutput {
                bin: &mut new_bin,
                limits,
                peak,
            };
            let offset = decode_meshopt_view(mo, byte_length, orig_bin, path, &mut output, &ctx)?;
            decompressed += 1;
            if let Some(obj) = bv.as_object_mut() {
                super::remove_extension(obj, EXT_MESHOPT);
            }
            offset
        } else if buf_idx == 0 {
            let slice = checked_slice(orig_bin, byte_offset, byte_length, path, EXT_MESHOPT, &ctx)?;
            check_view_len(byte_length, limits, path, EXT_MESHOPT, &ctx)?;
            append_aligned(&mut new_bin, slice, limits, peak, path, EXT_MESHOPT)?
        } else if let Some(&mapped) = buffer_remap.get(&buf_idx) {
            bv["buffer"] = Value::from(mapped);
            continue;
        } else {
            return Err(ext_err(
                path,
                EXT_MESHOPT,
                format!("{ctx}: uncompressed view references non-embedded buffer[{buf_idx}]"),
            ));
        };
        bv["buffer"] = Value::from(0);
        bv["byteOffset"] = Value::from(new_off);
    }

    if !kept_buffers.is_empty() {
        doc["buffers"] = Value::Array(kept_buffers);
    }
    Ok((new_bin, decompressed))
}

fn dequantize_single_accessor(
    expand: &mut ExpandCtx<'_>,
    acc_idx: usize,
    semantic: &str,
    morph: bool,
    cache: &mut HashMap<(usize, bool), usize>,
) -> Result<usize, GlbNormalizeError> {
    let ctx = format!("{semantic} accessor[{acc_idx}]");
    let layout = accessor_layout(
        expand.doc,
        expand.bin,
        acc_idx,
        expand.path,
        EXT_QUANTIZATION,
        &ctx,
    )?;
    let (type_name, expected_comps, include_bounds) = match semantic {
        "POSITION" => ("VEC3", 3, true),
        "NORMAL" => ("VEC3", 3, false),
        "TANGENT" if morph => ("VEC3", 3, false),
        "TANGENT" | "WEIGHTS_0" => ("VEC4", 4, false),
        "COLOR_0" if layout.components == 3 => ("VEC3", 3, false),
        "COLOR_0" if layout.components == 4 => ("VEC4", 4, false),
        s if s.starts_with("TEXCOORD_") => ("VEC2", 2, false),
        _ => {
            return Err(ext_err(
                expand.path,
                EXT_QUANTIZATION,
                format!("{ctx}: unsupported attribute semantic"),
            ));
        }
    };
    if layout.components != expected_comps {
        return Err(ext_err(
            expand.path,
            EXT_QUANTIZATION,
            format!(
                "{ctx}: expected {expected_comps} components, got {}",
                layout.components
            ),
        ));
    }
    let has_bounds = include_bounds
        || expand.doc["accessors"][acc_idx].get("min").is_some()
        || expand.doc["accessors"][acc_idx].get("max").is_some();
    // Each use must match its role. Once validated, only the bounds policy can differ.
    let slot = match cache.entry((acc_idx, has_bounds)) {
        Entry::Occupied(hit) => return Ok(*hit.get()),
        Entry::Vacant(slot) => slot,
    };
    let output =
        expand.emit_f32_accessor(&layout, type_name, has_bounds, &ctx, |values, dst| {
            for (slot, value) in dst.iter_mut().zip(values) {
                *slot = value as f32;
            }
        })?;
    slot.insert(output);
    Ok(output)
}

/// Dequantizes Bevy-incompatible quantized vertex and morph-target attributes to `f32`.
pub(crate) fn dequantize_vertex_attributes(
    doc: &mut Value,
    bin: &mut Vec<u8>,
    path: &str,
    limits: &GlbDecodeLimits,
    peak: &mut PeakTracker,
) -> Result<usize, GlbNormalizeError> {
    with_meshes(doc, |doc, meshes| {
        let mut cache = HashMap::new();
        let mut expand = ExpandCtx {
            doc,
            bin,
            limits,
            peak,
            path,
            extension: EXT_QUANTIZATION,
        };
        for (mi, pi, prim) in primitives_mut(meshes) {
            for (morph, sem, index, acc_idx) in vertex_attributes(prim) {
                let Some(acc) = expand.doc["accessors"].get(acc_idx) else {
                    if morph {
                        continue;
                    }
                    return Err(invalid_container(
                        path,
                        format!(
                            "meshes[{mi}].primitives[{pi}].attributes.{sem} accessor[{acc_idx}] out of range"
                        ),
                    ));
                };
                if !morph && sem == "JOINTS_0" {
                    let ct = acc
                        .get("componentType")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let norm = acc
                        .get("normalized")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    if norm || !matches!(ct, 5121 | 5123) {
                        return Err(ext_err(
                            path,
                            EXT_QUANTIZATION,
                            format!(
                                "JOINTS_0 accessor[{acc_idx}] must be unnormalized u8 or u16 (got ct={ct}, norm={norm})"
                            ),
                        ));
                    }
                    continue;
                }
                if !attr_needs_dequant(sem, acc) {
                    continue;
                }
                let new_idx =
                    dequantize_single_accessor(&mut expand, acc_idx, sem, morph, &mut cache)?;
                *index = Value::from(new_idx);
            }
        }
        Ok(cache.len())
    })
}

/// A far tier names the colour channel entry of each corner in `_ASHFOX_ENTRY`. Stock Bevy drops
/// unknown attributes, so the entry moves into vertex alpha, which a model proxy does not use.
pub(crate) fn fold_channel_entries(
    doc: &mut Value,
    bin: &mut Vec<u8>,
    path: &str,
    limits: &GlbDecodeLimits,
    peak: &mut PeakTracker,
) -> Result<(), GlbNormalizeError> {
    const ENTRY: &str = "_ASHFOX_ENTRY";
    with_meshes(doc, |doc, meshes| {
        let mut expand = ExpandCtx {
            doc,
            bin,
            limits,
            peak,
            path,
            extension: ENTRY,
        };
        for (_, _, prim) in primitives_mut(meshes) {
            let attribute = |name: &str| prim["attributes"][name].as_u64().map(|i| i as usize);
            let (Some(entry), Some(color)) = (attribute(ENTRY), attribute("COLOR_0")) else {
                continue;
            };
            let layout = |i| accessor_layout(expand.doc, expand.bin, i, path, ENTRY, ENTRY);
            let (entry, color) = (layout(entry)?, layout(color)?);
            if entry.component_type != 5121 || entry.count != color.count {
                return Err(ext_err(path, ENTRY, "one u8 entry per colour is expected"));
            }
            let entries: Vec<u8> = entry.elements(expand.bin).map(|e| e[0]).collect();
            let next = std::cell::Cell::new(0);
            let folded =
                expand.emit_f32_accessor(&color, "VEC4", false, ENTRY, |rgb, out| {
                    out[..3].copy_from_slice(&[rgb[0] as f32, rgb[1] as f32, rgb[2] as f32]);
                    out[3] = f32::from(entries[next.replace(next.get() + 1)]) / 255.0;
                })?;
            prim["attributes"]["COLOR_0"] = Value::from(folded);
            if let Some(attributes) = prim["attributes"].as_object_mut() {
                attributes.remove(ENTRY);
            }
            prim["extras"]["ashfoxEntries"] = Value::Bool(true);
        }
        Ok(())
    })
}

/// Validates index accessor layouts and confirms every index is within `POSITION` vertex count.
pub(crate) fn validate_primitive_indices(
    doc: &Value,
    bin: &[u8],
    path: &str,
) -> Result<(), GlbNormalizeError> {
    let Some(meshes) = doc.get("meshes").and_then(Value::as_array) else {
        return Ok(());
    };
    for (mi, mesh) in meshes.iter().enumerate() {
        let Some(prims) = mesh.get("primitives").and_then(Value::as_array) else {
            continue;
        };
        for (pi, prim) in prims.iter().enumerate() {
            let Some(idx_acc) = prim
                .get("indices")
                .and_then(Value::as_u64)
                .map(|i| i as usize)
            else {
                continue;
            };
            let pos_acc = prim
                .get("attributes")
                .and_then(|a| a.get("POSITION"))
                .and_then(Value::as_u64)
                .map(|i| i as usize)
                .ok_or_else(|| {
                    invalid_container(
                        path,
                        format!("meshes[{mi}].primitives[{pi}] missing POSITION"),
                    )
                })?;
            let ctx = format!("meshes[{mi}].primitives[{pi}]");
            let pos_layout = accessor_layout(doc, bin, pos_acc, path, "GLB", &ctx)?;
            let idx_layout = accessor_layout(doc, bin, idx_acc, path, "GLB", &ctx)?;
            if idx_layout.components != 1 || idx_layout.normalized {
                return Err(invalid_container(
                    path,
                    format!("{ctx}: index accessor[{idx_acc}] must be unnormalized SCALAR"),
                ));
            }
            for (i, bytes) in idx_layout.elements(bin).enumerate() {
                let v = match idx_layout.component_type {
                    5121 => u32::from(bytes[0]),
                    5123 => u32::from(u16::from_le_bytes([bytes[0], bytes[1]])),
                    5125 => u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]),
                    ct => {
                        return Err(invalid_container(
                            path,
                            format!("{ctx}: unsupported index componentType {ct}"),
                        ));
                    }
                };
                if v as usize >= pos_layout.count {
                    return Err(invalid_container(
                        path,
                        format!(
                            "{ctx}: index {v} at element {i} >= vertex count {}",
                            pos_layout.count
                        ),
                    ));
                }
            }
        }
    }
    Ok(())
}
