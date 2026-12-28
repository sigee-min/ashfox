//! `EXT_mesh_gpu_instancing` expansion into shared-mesh child nodes for Bevy 0.20.1.

use super::{
    AccessorLayout, EXT_GPU_INSTANCING, GlbDecodeLimits, GlbNormalizeError, PeakTracker,
    accessor_layout, ext_err, invalid_container, json_usize, limit_err, read_component_f64,
};
use serde_json::{Map, Value};

/// Hard ceiling on total nodes after expanding `EXT_mesh_gpu_instancing`.
const MAX_EXPANDED_NODES: usize = 65_536;
/// Cap the cross product of animated weights and generated children across clips.
const MAX_EXPANDED_CHANNELS: usize = 65_536;

/// Returns true if any node declares `EXT_mesh_gpu_instancing`.
pub(crate) fn has_gpu_instancing(doc: &Value) -> bool {
    doc.get("nodes")
        .and_then(Value::as_array)
        .is_some_and(|nodes| {
            nodes.iter().any(|n| {
                n.get("extensions")
                    .and_then(|e| e.get(EXT_GPU_INSTANCING))
                    .is_some()
            })
        })
}

#[derive(Clone, Copy)]
struct InstAttrs {
    translation: Option<AccessorLayout>,
    rotation: Option<AccessorLayout>,
    scale: Option<AccessorLayout>,
    count: usize,
}

struct NodePlan {
    node_idx: usize,
    first_child: usize,
    mesh_idx: usize,
    weights: Option<Value>,
    attrs: InstAttrs,
}

fn decimal_digits(mut n: usize) -> usize {
    let mut digits = 1;
    while n >= 10 {
        n /= 10;
        digits += 1;
    }
    digits
}

fn clean_f32(v: f32) -> f32 {
    if v == 0.0 { 0.0 } else { v }
}

fn parse_inst_attrs(
    doc: &Value,
    bin: &[u8],
    ext_val: &Value,
    path: &str,
    ctx: &str,
) -> Result<InstAttrs, GlbNormalizeError> {
    let ext_obj = ext_val.as_object().ok_or_else(|| {
        ext_err(
            path,
            EXT_GPU_INSTANCING,
            format!("{ctx}: must be an object"),
        )
    })?;
    for key in ext_obj.keys() {
        if key != "attributes" && key != "extras" {
            return Err(ext_err(
                path,
                EXT_GPU_INSTANCING,
                format!("{ctx}: unsupported extension property '{key}'"),
            ));
        }
    }
    let attrs_obj = ext_obj
        .get("attributes")
        .and_then(Value::as_object)
        .filter(|m| !m.is_empty())
        .ok_or_else(|| {
            ext_err(
                path,
                EXT_GPU_INSTANCING,
                format!("{ctx}: missing non-empty 'attributes' object"),
            )
        })?;

    let mut translation = None;
    let mut rotation = None;
    let mut scale = None;
    let mut count: Option<usize> = None;

    for (sem, acc_val) in attrs_obj {
        let acc_idx = acc_val
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .ok_or_else(|| {
                ext_err(
                    path,
                    EXT_GPU_INSTANCING,
                    format!("{ctx}: attribute '{sem}' must be an accessor index"),
                )
            })?;
        let attr_ctx = format!("{ctx}.{sem}");
        let layout = accessor_layout(doc, bin, acc_idx, path, EXT_GPU_INSTANCING, &attr_ctx)?;
        if layout.count == 0 {
            return Err(ext_err(
                path,
                EXT_GPU_INSTANCING,
                format!("{attr_ctx}: instance count must be > 0"),
            ));
        }
        match count {
            None => count = Some(layout.count),
            Some(prev) if prev != layout.count => {
                return Err(ext_err(
                    path,
                    EXT_GPU_INSTANCING,
                    format!(
                        "{attr_ctx}: count {} does not match previous attribute count {prev}",
                        layout.count
                    ),
                ));
            }
            Some(_) => {}
        }
        match sem.as_str() {
            "TRANSLATION" => {
                if layout.components != 3 || layout.component_type != 5126 || layout.normalized {
                    return Err(ext_err(
                        path,
                        EXT_GPU_INSTANCING,
                        format!("{attr_ctx}: expected unnormalized f32 VEC3"),
                    ));
                }
                translation = Some(layout);
            }
            "ROTATION" => {
                let valid_ct = (layout.component_type == 5126 && !layout.normalized)
                    || (matches!(layout.component_type, 5120 | 5122) && layout.normalized);
                if layout.components != 4 || !valid_ct {
                    return Err(ext_err(
                        path,
                        EXT_GPU_INSTANCING,
                        format!("{attr_ctx}: expected f32 or normalized i8/i16 VEC4"),
                    ));
                }
                rotation = Some(layout);
            }
            "SCALE" => {
                if layout.components != 3 || layout.component_type != 5126 || layout.normalized {
                    return Err(ext_err(
                        path,
                        EXT_GPU_INSTANCING,
                        format!("{attr_ctx}: expected unnormalized f32 VEC3"),
                    ));
                }
                scale = Some(layout);
            }
            other => {
                return Err(ext_err(
                    path,
                    EXT_GPU_INSTANCING,
                    format!("{ctx}: unsupported attribute semantic '{other}'"),
                ));
            }
        }
    }

    Ok(InstAttrs {
        translation,
        rotation,
        scale,
        count: count.unwrap_or(0),
    })
}

fn read_vec3(
    bin: &[u8],
    layout: &AccessorLayout,
    idx: usize,
    path: &str,
    ctx: &str,
) -> Result<[f32; 3], GlbNormalizeError> {
    let base = layout.offset + idx * layout.stride;
    let mut out = [0.0f32; 3];
    for (c, slot) in out.iter_mut().enumerate() {
        let off = base + c * 4;
        let v = f32::from_le_bytes([bin[off], bin[off + 1], bin[off + 2], bin[off + 3]]);
        if !v.is_finite() {
            return Err(ext_err(
                path,
                EXT_GPU_INSTANCING,
                format!("{ctx}: non-finite value at instance {idx} component {c}"),
            ));
        }
        *slot = clean_f32(v);
    }
    Ok(out)
}

fn read_quat(
    bin: &[u8],
    layout: &AccessorLayout,
    idx: usize,
    path: &str,
    ctx: &str,
) -> Result<[f32; 4], GlbNormalizeError> {
    let base = layout.offset + idx * layout.stride;
    let comp_size = layout.elem_size / 4;
    let mut q = [0.0f64; 4];
    for (c, slot) in q.iter_mut().enumerate() {
        let off = base + c * comp_size;
        *slot = read_component_f64(
            &bin[off..off + comp_size],
            layout.component_type,
            layout.normalized,
            path,
            EXT_GPU_INSTANCING,
        )?;
    }
    let len_sq = q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3];
    if !len_sq.is_finite() || len_sq <= 1e-12 {
        return Err(ext_err(
            path,
            EXT_GPU_INSTANCING,
            format!("{ctx}: degenerate or non-finite rotation quaternion at instance {idx}"),
        ));
    }
    let inv = if (len_sq - 1.0).abs() > 1e-6 {
        len_sq.sqrt().recip()
    } else {
        1.0
    };
    let mut out = [0.0f32; 4];
    for (c, slot) in out.iter_mut().enumerate() {
        let v = (q[c] * inv) as f32;
        if !v.is_finite() {
            return Err(ext_err(
                path,
                EXT_GPU_INSTANCING,
                format!("{ctx}: non-finite normalized quaternion at instance {idx}"),
            ));
        }
        *slot = clean_f32(v);
    }
    Ok(out)
}

fn validate_attr_values(
    bin: &[u8],
    attrs: &InstAttrs,
    path: &str,
    ctx: &str,
) -> Result<(), GlbNormalizeError> {
    for i in 0..attrs.count {
        if let Some(ref tr) = attrs.translation {
            read_vec3(bin, tr, i, path, &format!("{ctx}.TRANSLATION"))?;
        }
        if let Some(ref ro) = attrs.rotation {
            read_quat(bin, ro, i, path, &format!("{ctx}.ROTATION"))?;
        }
        if let Some(ref sc) = attrs.scale {
            read_vec3(bin, sc, i, path, &format!("{ctx}.SCALE"))?;
        }
    }
    Ok(())
}

/// Conservative minimum serialized JSON bytes added by expanding one node's instances.
fn estimate_added_json_bytes(
    mesh_idx: usize,
    attrs: &InstAttrs,
    weights_bytes: usize,
    first_child_idx: usize,
) -> Option<usize> {
    let mut per_node = 10usize.checked_add(decimal_digits(mesh_idx))?;
    if attrs.translation.is_some() {
        per_node += 22;
    }
    if attrs.rotation.is_some() {
        per_node += 21;
    }
    if attrs.scale.is_some() {
        per_node += 16;
    }
    per_node += weights_bytes;
    let last_child_idx = first_child_idx.saturating_add(attrs.count);
    per_node += decimal_digits(last_child_idx) + 1;
    attrs.count.checked_mul(per_node)
}

fn build_instance_node(
    bin: &[u8],
    plan: &NodePlan,
    idx: usize,
    path: &str,
    ctx: &str,
) -> Result<Value, GlbNormalizeError> {
    let mut obj = Map::with_capacity(5);
    obj.insert("mesh".into(), Value::from(plan.mesh_idx));
    if let Some(ref w) = plan.weights {
        obj.insert("weights".into(), w.clone());
    }
    if let Some(ref tr) = plan.attrs.translation {
        let v = read_vec3(bin, tr, idx, path, &format!("{ctx}.TRANSLATION"))?;
        if v != [0.0, 0.0, 0.0] {
            obj.insert(
                "translation".into(),
                v.into_iter().map(Value::from).collect(),
            );
        }
    }
    if let Some(ref ro) = plan.attrs.rotation {
        let v = read_quat(bin, ro, idx, path, &format!("{ctx}.ROTATION"))?;
        if v != [0.0, 0.0, 0.0, 1.0] {
            obj.insert("rotation".into(), v.into_iter().map(Value::from).collect());
        }
    }
    if let Some(ref sc) = plan.attrs.scale {
        let v = read_vec3(bin, sc, idx, path, &format!("{ctx}.SCALE"))?;
        if v != [1.0, 1.0, 1.0] {
            obj.insert("scale".into(), v.into_iter().map(Value::from).collect());
        }
    }
    Ok(Value::Object(obj))
}

/// Plan each redirect before allocating expanded nodes or cloning channel metadata.
/// Node plans are in source index order. Generated ranges exclude existing children.
fn weight_channels(
    doc: &Value,
    plans: &[NodePlan],
    added_json: &mut usize,
    path: &str,
) -> Result<Vec<WeightChannel>, GlbNormalizeError> {
    let mut redirects = Vec::new();
    let mut count = 0usize;
    let overflow = || {
        limit_err(
            path,
            EXT_GPU_INSTANCING,
            "expanded animation channel overflow",
        )
    };
    for (clip, animation) in doc["animations"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        let Some(channels) = animation["channels"].as_array() else {
            continue;
        };
        for (index, channel) in channels.iter().enumerate() {
            let target = &channel["target"];
            if target["path"] != "weights" {
                continue;
            }
            let Some(node) = target["node"]
                .as_u64()
                .and_then(|n| usize::try_from(n).ok())
            else {
                continue;
            };
            let Ok(i) = plans.binary_search_by_key(&node, |plan| plan.node_idx) else {
                continue;
            };
            let plan = &plans[i];
            let copies = plan.attrs.count - 1;
            count = count.checked_add(plan.attrs.count).ok_or_else(overflow)?;
            if count > MAX_EXPANDED_CHANNELS {
                return Err(limit_err(
                    path,
                    EXT_GPU_INSTANCING,
                    "expanded animation channel count exceeds limit",
                ));
            }
            // Include the comma for each copy and allow the widest child index,
            // including the replacement in the original channel.
            let bytes = serde_json::to_vec(channel)
                .map_err(|e| invalid_container(path, format!("JSON serialize failed: {e}")))?
                .len();
            let growth = decimal_digits(plan.first_child + copies) - decimal_digits(node);
            let extra = bytes
                .checked_add(1)
                .and_then(|n| n.checked_mul(copies))
                .and_then(|n| n.checked_add(growth.checked_mul(plan.attrs.count)?))
                .ok_or_else(overflow)?;
            *added_json = added_json.checked_add(extra).ok_or_else(overflow)?;
            redirects.push(WeightChannel {
                clip,
                index,
                children: plan.first_child..plan.first_child + plan.attrs.count,
            });
        }
    }
    Ok(redirects)
}

struct WeightChannel {
    clip: usize,
    index: usize,
    children: std::ops::Range<usize>,
}

/// Validates and expands all `EXT_mesh_gpu_instancing` nodes into shared-mesh child nodes.
///
/// The original node retains its transform, name, extras, ordinary children, camera, scene
/// membership, and transform tracks; its `mesh`, `weights`, and weight tracks move onto the `count`
/// child nodes so no extra origin copy is created and mesh geometry is never duplicated.
pub(crate) fn expand_gpu_instancing(
    doc: &mut Value,
    bin: &[u8],
    path: &str,
    limits: &GlbDecodeLimits,
    peak: &mut PeakTracker,
) -> Result<usize, GlbNormalizeError> {
    let mesh_count = doc
        .get("meshes")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let nodes_len = doc
        .get("nodes")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    if nodes_len == 0 {
        return Ok(0);
    }

    let mut plans = Vec::new();
    let mut total_new_nodes = 0usize;
    let mut total_est_bytes = 0usize;

    {
        let nodes = doc
            .get("nodes")
            .and_then(Value::as_array)
            .ok_or_else(|| invalid_container(path, "missing nodes array"))?;
        for (node_idx, node) in nodes.iter().enumerate() {
            let Some(ext_val) = node
                .get("extensions")
                .and_then(|e| e.get(EXT_GPU_INSTANCING))
            else {
                continue;
            };
            let ctx = format!("nodes[{node_idx}]");
            if node.get("skin").is_some() {
                return Err(ext_err(
                    path,
                    EXT_GPU_INSTANCING,
                    format!("{ctx}: skinned instancing is not supported"),
                ));
            }
            let mesh_idx = json_usize(node, "mesh", path, EXT_GPU_INSTANCING, &ctx)?;
            if mesh_idx >= mesh_count {
                return Err(ext_err(
                    path,
                    EXT_GPU_INSTANCING,
                    format!("{ctx}: mesh[{mesh_idx}] out of range"),
                ));
            }
            let attrs = parse_inst_attrs(doc, bin, ext_val, path, &ctx)?;
            let next_total = total_new_nodes.checked_add(attrs.count).ok_or_else(|| {
                limit_err(path, EXT_GPU_INSTANCING, "expanded node count overflow")
            })?;
            let projected_nodes = nodes_len
                .checked_add(next_total)
                .ok_or_else(|| limit_err(path, EXT_GPU_INSTANCING, "total node count overflow"))?;
            if projected_nodes > MAX_EXPANDED_NODES {
                return Err(limit_err(
                    path,
                    EXT_GPU_INSTANCING,
                    format!(
                        "{ctx}: expanded node count {projected_nodes} exceeds limit {MAX_EXPANDED_NODES}"
                    ),
                ));
            }
            let weights = node.get("weights").cloned();
            let weights_bytes = weights
                .as_ref()
                .and_then(Value::as_array)
                .map_or(0, |w| 11 + w.len() * 2);
            let est_bytes = estimate_added_json_bytes(
                mesh_idx,
                &attrs,
                weights_bytes,
                nodes_len + total_new_nodes,
            )
            .ok_or_else(|| {
                limit_err(path, EXT_GPU_INSTANCING, "expanded JSON estimate overflow")
            })?;
            let next_est = total_est_bytes.checked_add(est_bytes).ok_or_else(|| {
                limit_err(path, EXT_GPU_INSTANCING, "expanded JSON estimate overflow")
            })?;
            if next_est > limits.max_json_bytes {
                return Err(limit_err(
                    path,
                    EXT_GPU_INSTANCING,
                    format!(
                        "{ctx}: expanded JSON size exceeds limit {}",
                        limits.max_json_bytes
                    ),
                ));
            }
            validate_attr_values(bin, &attrs, path, &ctx)?;
            total_new_nodes = next_total;
            total_est_bytes = next_est;
            plans.push(NodePlan {
                node_idx,
                first_child: projected_nodes - attrs.count,
                mesh_idx,
                weights,
                attrs,
            });
        }
    }

    if plans.is_empty() {
        return Ok(0);
    }

    let redirects = weight_channels(doc, &plans, &mut total_est_bytes, path)?;
    let base_json_bytes = serde_json::to_vec(doc)
        .map_err(|e| invalid_container(path, format!("JSON serialize failed: {e}")))?
        .len();
    let projected_json = base_json_bytes
        .checked_add(total_est_bytes)
        .ok_or_else(|| limit_err(path, EXT_GPU_INSTANCING, "expanded JSON size overflow"))?;
    if projected_json > limits.max_json_bytes {
        return Err(limit_err(
            path,
            EXT_GPU_INSTANCING,
            format!(
                "expanded JSON size {projected_json} exceeds limit {}",
                limits.max_json_bytes
            ),
        ));
    }

    peak.add(total_est_bytes);
    for redirect in redirects {
        let channels = doc["animations"][redirect.clip]["channels"]
            .as_array_mut()
            .expect("planned channels");
        let index = redirect.index;
        channels[index]["target"]["node"] = redirect.children.start.into();
        for child in redirect.children.skip(1) {
            let mut copy = channels[index].clone();
            copy["target"]["node"] = child.into();
            channels.push(copy);
        }
    }
    let nodes = doc
        .get_mut("nodes")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| invalid_container(path, "missing nodes array"))?;
    nodes.reserve(total_new_nodes);

    for plan in &plans {
        let ctx = format!("nodes[{}]", plan.node_idx);
        for i in 0..plan.attrs.count {
            nodes.push(build_instance_node(bin, plan, i, path, &ctx)?);
        }
        let parent = &mut nodes[plan.node_idx];
        if let Some(obj) = parent.as_object_mut() {
            obj.remove("mesh");
            obj.remove("weights");
            if let Some(exts) = obj.get_mut("extensions").and_then(Value::as_object_mut) {
                exts.remove(EXT_GPU_INSTANCING);
                if exts.is_empty() {
                    obj.remove("extensions");
                }
            }
            let child_entry = obj
                .entry("children")
                .or_insert_with(|| Value::Array(Vec::new()));
            let arr = child_entry.as_array_mut().ok_or_else(|| {
                ext_err(
                    path,
                    EXT_GPU_INSTANCING,
                    format!("{ctx}: 'children' must be an array"),
                )
            })?;
            arr.reserve(plan.attrs.count);
            for offset in 0..plan.attrs.count {
                arr.push(Value::from(plan.first_child + offset));
            }
        }
    }

    Ok(total_new_nodes)
}
