//! `EXT_meshopt_compression` decoding, `KHR_mesh_quantization` resolution, and index checks.

use super::{
    EXT_MESHOPT, EXT_QUANTIZATION, GlbDecodeLimits, GlbNormalizeError, PeakTracker,
    accessor_layout, append_aligned, check_view_len, checked_aligned_len, checked_slice, ext_err,
    invalid_container, json_opt_usize, json_usize, limit_err, push_f32_accessor,
    read_component_f64,
};
use serde_json::Value;
use std::collections::HashMap;

pub(crate) fn has_meshopt_views(doc: &Value) -> bool {
    doc.get("bufferViews")
        .and_then(Value::as_array)
        .is_some_and(|bvs| {
            bvs.iter().any(|bv| {
                bv.get("extensions")
                    .and_then(|e| e.get(EXT_MESHOPT))
                    .is_some()
            })
        })
}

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

pub(crate) fn needs_vertex_dequantization(doc: &Value) -> bool {
    let Some(accs) = doc.get("accessors").and_then(Value::as_array) else {
        return false;
    };
    let Some(meshes) = doc.get("meshes").and_then(Value::as_array) else {
        return false;
    };
    for mesh in meshes {
        let Some(prims) = mesh.get("primitives").and_then(Value::as_array) else {
            continue;
        };
        for prim in prims {
            if let Some(attrs) = prim.get("attributes").and_then(Value::as_object) {
                for (sem, idx_val) in attrs {
                    if let Some(acc) = idx_val.as_u64().and_then(|i| accs.get(i as usize))
                        && attr_needs_dequant(sem, acc)
                    {
                        return true;
                    }
                }
            }
            if let Some(targets) = prim.get("targets").and_then(Value::as_array) {
                for target in targets {
                    if let Some(attrs) = target.as_object() {
                        for (sem, idx_val) in attrs {
                            if let Some(acc) = idx_val.as_u64().and_then(|i| accs.get(i as usize))
                                && attr_needs_dequant(sem, acc)
                            {
                                return true;
                            }
                        }
                    }
                }
            }
        }
    }
    false
}

struct ViewBudget<'a> {
    current_bin_len: usize,
    limits: &'a GlbDecodeLimits,
    peak: &'a mut PeakTracker,
}

fn decode_meshopt_view(
    mo: &Value,
    expected_byte_len: usize,
    orig_bin: &[u8],
    path: &str,
    budget: &mut ViewBudget<'_>,
    ctx: &str,
) -> Result<Vec<u8>, GlbNormalizeError> {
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
    check_view_len(decoded_len, budget.limits, path, EXT_MESHOPT, ctx)?;
    if expected_byte_len != decoded_len {
        return Err(ext_err(
            path,
            EXT_MESHOPT,
            format!(
                "{ctx}: bufferView.byteLength {expected_byte_len} != count*stride {decoded_len}"
            ),
        ));
    }
    checked_aligned_len(
        budget.current_bin_len,
        decoded_len,
        budget.limits,
        path,
        EXT_MESHOPT,
    )?;

    let src = checked_slice(orig_bin, byte_offset, byte_length, path, EXT_MESHOPT, ctx)?;
    let mut out = vec![0u8; decoded_len];
    budget.peak.add(decoded_len);
    match mode {
        "ATTRIBUTES" => {
            meshoptimizer::decode_vertex_buffer(&mut out, count, byte_stride, src, src.len())
                .map_err(|e| {
                    ext_err(
                        path,
                        EXT_MESHOPT,
                        format!("{ctx}: vertex decode failed: {e}"),
                    )
                })?;
            match filter {
                "NONE" => {}
                "OCTAHEDRAL" => meshoptimizer::decode_filter_oct(&mut out, count, byte_stride)
                    .map_err(|e| {
                        ext_err(
                            path,
                            EXT_MESHOPT,
                            format!("{ctx}: octahedral filter failed: {e}"),
                        )
                    })?,
                "QUATERNION" => meshoptimizer::decode_filter_quat(&mut out, count, byte_stride)
                    .map_err(|e| {
                        ext_err(
                            path,
                            EXT_MESHOPT,
                            format!("{ctx}: quaternion filter failed: {e}"),
                        )
                    })?,
                "EXPONENTIAL" => meshoptimizer::decode_filter_exp(&mut out, count, byte_stride)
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
            if byte_stride == 2 {
                let mut indices = vec![0u16; count];
                budget.peak.add(decoded_len);
                let res = if mode == "TRIANGLES" {
                    meshoptimizer::decode_index_buffer(&mut indices, count, src, src.len())
                } else {
                    meshoptimizer::decode_index_sequence(&mut indices, count, src, src.len())
                };
                if let Err(e) = res {
                    budget.peak.sub(decoded_len);
                    budget.peak.sub(decoded_len);
                    return Err(ext_err(
                        path,
                        EXT_MESHOPT,
                        format!("{ctx}: index decode failed: {e}"),
                    ));
                }
                for (dst, idx) in out.as_chunks_mut::<2>().0.iter_mut().zip(indices) {
                    *dst = idx.to_le_bytes();
                }
                budget.peak.sub(decoded_len);
            } else {
                let mut indices = vec![0u32; count];
                budget.peak.add(decoded_len);
                let res = if mode == "TRIANGLES" {
                    meshoptimizer::decode_index_buffer(&mut indices, count, src, src.len())
                } else {
                    meshoptimizer::decode_index_sequence(&mut indices, count, src, src.len())
                };
                if let Err(e) = res {
                    budget.peak.sub(decoded_len);
                    budget.peak.sub(decoded_len);
                    return Err(ext_err(
                        path,
                        EXT_MESHOPT,
                        format!("{ctx}: index decode failed: {e}"),
                    ));
                }
                for (dst, idx) in out.as_chunks_mut::<4>().0.iter_mut().zip(indices) {
                    *dst = idx.to_le_bytes();
                }
                budget.peak.sub(decoded_len);
            }
        }
        _ => unreachable!(),
    }
    Ok(out)
}

/// Decompresses all `EXT_meshopt_compression` bufferViews into a fresh 4-byte-aligned BIN buffer.
pub(crate) fn decompress_views(
    doc: &mut Value,
    orig_bin: &[u8],
    path: &str,
    limits: &GlbDecodeLimits,
    peak: &mut PeakTracker,
) -> Result<(Vec<u8>, usize), GlbNormalizeError> {
    let bv_count = doc
        .get("bufferViews")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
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

    for bv_idx in 0..bv_count {
        let ctx = format!("bufferViews[{bv_idx}]");
        let (mo_opt, buf_idx, byte_offset, byte_length) = {
            let bv = &doc["bufferViews"][bv_idx];
            let mo = bv
                .get("extensions")
                .and_then(|e| e.get(EXT_MESHOPT))
                .cloned();
            let buf_idx = json_opt_usize(bv, "buffer", path, EXT_MESHOPT, &ctx)?.unwrap_or(0);
            let off = json_opt_usize(bv, "byteOffset", path, EXT_MESHOPT, &ctx)?.unwrap_or(0);
            let len = json_usize(bv, "byteLength", path, EXT_MESHOPT, &ctx)?;
            (mo, buf_idx, off, len)
        };
        if let Some(mo) = mo_opt {
            let mut budget = ViewBudget {
                current_bin_len: new_bin.len(),
                limits,
                peak,
            };
            let decoded = decode_meshopt_view(&mo, byte_length, orig_bin, path, &mut budget, &ctx)?;
            let new_off = append_aligned(&mut new_bin, &decoded, limits, peak, path, EXT_MESHOPT)?;
            peak.sub(decoded.len());
            decompressed += 1;
            let bv = &mut doc["bufferViews"][bv_idx];
            bv["buffer"] = Value::from(0);
            bv["byteOffset"] = Value::from(new_off);
            bv["byteLength"] = Value::from(decoded.len());
            if let Some(exts) = bv.get_mut("extensions").and_then(Value::as_object_mut) {
                exts.remove(EXT_MESHOPT);
                if exts.is_empty()
                    && let Some(obj) = bv.as_object_mut()
                {
                    obj.remove("extensions");
                }
            }
        } else if buf_idx == 0 {
            let slice = checked_slice(orig_bin, byte_offset, byte_length, path, EXT_MESHOPT, &ctx)?;
            check_view_len(byte_length, limits, path, EXT_MESHOPT, &ctx)?;
            let new_off = append_aligned(&mut new_bin, slice, limits, peak, path, EXT_MESHOPT)?;
            let bv = &mut doc["bufferViews"][bv_idx];
            bv["buffer"] = Value::from(0);
            bv["byteOffset"] = Value::from(new_off);
        } else if let Some(&mapped) = buffer_remap.get(&buf_idx) {
            doc["bufferViews"][bv_idx]["buffer"] = Value::from(mapped);
        } else {
            return Err(ext_err(
                path,
                EXT_MESHOPT,
                format!("{ctx}: uncompressed view references non-embedded buffer[{buf_idx}]"),
            ));
        }
    }

    if !kept_buffers.is_empty() {
        doc["buffers"] = Value::Array(kept_buffers);
    }
    Ok((new_bin, decompressed))
}

fn dequantize_single_accessor(
    doc: &mut Value,
    bin: &mut Vec<u8>,
    acc_idx: usize,
    semantic: &str,
    path: &str,
    limits: &GlbDecodeLimits,
    peak: &mut PeakTracker,
) -> Result<usize, GlbNormalizeError> {
    let ctx = format!("{semantic} accessor[{acc_idx}]");
    let layout = accessor_layout(doc, bin, acc_idx, path, EXT_QUANTIZATION, &ctx)?;
    let (type_name, expected_comps, include_bounds) = match semantic {
        "POSITION" => ("VEC3", 3, true),
        "NORMAL" => ("VEC3", 3, false),
        "TANGENT" => ("VEC4", 4, false),
        "WEIGHTS_0" => ("VEC4", 4, false),
        "COLOR_0" if layout.components == 3 => ("VEC3", 3, false),
        "COLOR_0" if layout.components == 4 => ("VEC4", 4, false),
        s if s.starts_with("TEXCOORD_") => ("VEC2", 2, false),
        _ => {
            return Err(ext_err(
                path,
                EXT_QUANTIZATION,
                format!("{ctx}: unsupported attribute semantic"),
            ));
        }
    };
    if layout.components != expected_comps {
        return Err(ext_err(
            path,
            EXT_QUANTIZATION,
            format!(
                "{ctx}: expected {expected_comps} components, got {}",
                layout.components
            ),
        ));
    }
    let comp_size = layout.elem_size / layout.components;
    let total_vals = layout.count.checked_mul(layout.components).ok_or_else(|| {
        limit_err(
            path,
            EXT_QUANTIZATION,
            format!("{ctx}: value count overflow"),
        )
    })?;
    let vec_bytes = total_vals.checked_mul(4).ok_or_else(|| {
        limit_err(
            path,
            EXT_QUANTIZATION,
            format!("{ctx}: buffer size overflow"),
        )
    })?;
    check_view_len(vec_bytes, limits, path, EXT_QUANTIZATION, &ctx)?;
    checked_aligned_len(bin.len(), vec_bytes, limits, path, EXT_QUANTIZATION)?;
    let mut values = Vec::with_capacity(total_vals);
    peak.add(vec_bytes);
    for i in 0..layout.count {
        let base = layout.offset + i * layout.stride;
        for c in 0..layout.components {
            let off = base + c * comp_size;
            let val = read_component_f64(
                &bin[off..off + comp_size],
                layout.component_type,
                layout.normalized,
                path,
                EXT_QUANTIZATION,
            )?;
            values.push(val as f32);
        }
    }
    let has_bounds = include_bounds
        || doc["accessors"][acc_idx].get("min").is_some()
        || doc["accessors"][acc_idx].get("max").is_some();
    let new_idx = push_f32_accessor(
        doc,
        bin,
        &values,
        layout.components,
        type_name,
        layout.count,
        has_bounds,
        Some(34962),
        limits,
        peak,
        path,
        EXT_QUANTIZATION,
    )?;
    peak.sub(vec_bytes);
    Ok(new_idx)
}

/// Dequantizes Bevy-incompatible quantized vertex and morph-target attributes to `f32`.
pub(crate) fn dequantize_vertex_attributes(
    doc: &mut Value,
    bin: &mut Vec<u8>,
    path: &str,
    limits: &GlbDecodeLimits,
    peak: &mut PeakTracker,
) -> Result<usize, GlbNormalizeError> {
    let mut cache: HashMap<(String, usize), usize> = HashMap::new();
    let mut unique_count = 0usize;
    let mesh_count = doc
        .get("meshes")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);

    for mi in 0..mesh_count {
        let prim_count = doc["meshes"][mi]
            .get("primitives")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        for pi in 0..prim_count {
            let attr_entries: Vec<(String, usize)> = doc["meshes"][mi]["primitives"][pi]
                .get("attributes")
                .and_then(Value::as_object)
                .map(|m| {
                    m.iter()
                        .filter_map(|(k, v)| v.as_u64().map(|i| (k.clone(), i as usize)))
                        .collect()
                })
                .unwrap_or_default();

            for (sem, acc_idx) in attr_entries {
                let acc = doc
                    .get("accessors")
                    .and_then(Value::as_array)
                    .and_then(|a| a.get(acc_idx))
                    .ok_or_else(|| {
                        invalid_container(
                            path,
                            format!("meshes[{mi}].primitives[{pi}].attributes.{sem} accessor[{acc_idx}] out of range"),
                        )
                    })?;
                if sem == "JOINTS_0" {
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
                if !attr_needs_dequant(&sem, acc) {
                    continue;
                }
                let key = (sem.clone(), acc_idx);
                let new_idx = if let Some(&hit) = cache.get(&key) {
                    hit
                } else {
                    let idx =
                        dequantize_single_accessor(doc, bin, acc_idx, &sem, path, limits, peak)?;
                    cache.insert(key, idx);
                    unique_count += 1;
                    idx
                };
                doc["meshes"][mi]["primitives"][pi]["attributes"][&sem] = Value::from(new_idx);
            }

            let target_count = doc["meshes"][mi]["primitives"][pi]
                .get("targets")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            for ti in 0..target_count {
                let t_entries: Vec<(String, usize)> =
                    doc["meshes"][mi]["primitives"][pi]["targets"][ti]
                        .as_object()
                        .map(|m| {
                            m.iter()
                                .filter_map(|(k, v)| v.as_u64().map(|i| (k.clone(), i as usize)))
                                .collect()
                        })
                        .unwrap_or_default();
                for (sem, acc_idx) in t_entries {
                    let acc = &doc["accessors"][acc_idx];
                    if !attr_needs_dequant(&sem, acc) {
                        continue;
                    }
                    let key = (sem.clone(), acc_idx);
                    let new_idx = if let Some(&hit) = cache.get(&key) {
                        hit
                    } else {
                        let idx = dequantize_single_accessor(
                            doc, bin, acc_idx, &sem, path, limits, peak,
                        )?;
                        cache.insert(key, idx);
                        unique_count += 1;
                        idx
                    };
                    doc["meshes"][mi]["primitives"][pi]["targets"][ti][&sem] = Value::from(new_idx);
                }
            }
        }
    }
    Ok(unique_count)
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
            for i in 0..idx_layout.count {
                let off = idx_layout.offset + i * idx_layout.stride;
                let v = match idx_layout.component_type {
                    5121 => u32::from(bin[off]),
                    5123 => u32::from(u16::from_le_bytes([bin[off], bin[off + 1]])),
                    5125 => {
                        u32::from_le_bytes([bin[off], bin[off + 1], bin[off + 2], bin[off + 3]])
                    }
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
