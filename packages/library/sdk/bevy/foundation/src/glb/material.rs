//! `KHR_texture_transform` preservation and exact per-slot UV baking for Bevy 0.20.1.

use super::{
    EXT_TEX_TRANSFORM, GlbDecodeLimits, GlbNormalizeError, PeakTracker, accessor_layout, ext_err,
    limit_err, push_f32_accessor, read_component_f64,
};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq)]
struct TextureTransform {
    offset: [f64; 2],
    scale: [f64; 2],
    rotation: f64,
    tex_coord_override: Option<u32>,
}

impl Default for TextureTransform {
    fn default() -> Self {
        Self {
            offset: [0.0, 0.0],
            scale: [1.0, 1.0],
            rotation: 0.0,
            tex_coord_override: None,
        }
    }
}

impl TextureTransform {
    fn is_identity_affine(&self) -> bool {
        self.offset == [0.0, 0.0] && self.scale == [1.0, 1.0] && self.rotation == 0.0
    }

    fn key(&self) -> [u64; 5] {
        let nb = |x: f64| {
            if x == 0.0 {
                0.0_f64.to_bits()
            } else {
                x.to_bits()
            }
        };
        [
            nb(self.offset[0]),
            nb(self.offset[1]),
            nb(self.scale[0]),
            nb(self.scale[1]),
            nb(self.rotation),
        ]
    }

    fn same_affine(&self, other: &Self) -> bool {
        self.offset == other.offset && self.scale == other.scale && self.rotation == other.rotation
    }

    fn apply(&self, u: f64, v: f64) -> [f32; 2] {
        let (s, c) = self.rotation.sin_cos();
        let su = u * self.scale[0];
        let sv = v * self.scale[1];
        [
            (self.offset[0] + c * su + s * sv) as f32,
            (self.offset[1] - s * su + c * sv) as f32,
        ]
    }
}

#[derive(Clone, Copy)]
enum SlotPath {
    BaseColor,
    MetallicRoughness,
    Normal,
    Occlusion,
    Emissive,
}

const SLOTS: &[SlotPath] = &[
    SlotPath::BaseColor,
    SlotPath::MetallicRoughness,
    SlotPath::Normal,
    SlotPath::Occlusion,
    SlotPath::Emissive,
];

fn slot_info(mat: &Value, slot: SlotPath) -> Option<&Value> {
    match slot {
        SlotPath::BaseColor => mat.get("pbrMetallicRoughness")?.get("baseColorTexture"),
        SlotPath::MetallicRoughness => mat
            .get("pbrMetallicRoughness")?
            .get("metallicRoughnessTexture"),
        SlotPath::Normal => mat.get("normalTexture"),
        SlotPath::Occlusion => mat.get("occlusionTexture"),
        SlotPath::Emissive => mat.get("emissiveTexture"),
    }
}

fn slot_info_mut(mat: &mut Value, slot: SlotPath) -> Option<&mut Value> {
    match slot {
        SlotPath::BaseColor => mat
            .get_mut("pbrMetallicRoughness")?
            .get_mut("baseColorTexture"),
        SlotPath::MetallicRoughness => mat
            .get_mut("pbrMetallicRoughness")?
            .get_mut("metallicRoughnessTexture"),
        SlotPath::Normal => mat.get_mut("normalTexture"),
        SlotPath::Occlusion => mat.get_mut("occlusionTexture"),
        SlotPath::Emissive => mat.get_mut("emissiveTexture"),
    }
}

fn parse_vec2(
    v: &Value,
    path: &str,
    ctx: &str,
    field: &str,
) -> Result<[f64; 2], GlbNormalizeError> {
    let arr = v.as_array().filter(|a| a.len() == 2).ok_or_else(|| {
        ext_err(
            path,
            EXT_TEX_TRANSFORM,
            format!("{ctx}: '{field}' must be [f64; 2]"),
        )
    })?;
    let x = arr[0].as_f64().filter(|n| n.is_finite()).ok_or_else(|| {
        ext_err(
            path,
            EXT_TEX_TRANSFORM,
            format!("{ctx}: non-finite '{field}[0]'"),
        )
    })?;
    let y = arr[1].as_f64().filter(|n| n.is_finite()).ok_or_else(|| {
        ext_err(
            path,
            EXT_TEX_TRANSFORM,
            format!("{ctx}: non-finite '{field}[1]'"),
        )
    })?;
    Ok([x, y])
}

fn parse_transform(
    info: &Value,
    path: &str,
    ctx: &str,
) -> Result<(u32, Option<TextureTransform>), GlbNormalizeError> {
    let base_tc =
        match info.get("texCoord") {
            None => 0u32,
            Some(v) => u32::try_from(v.as_u64().ok_or_else(|| {
                ext_err(path, EXT_TEX_TRANSFORM, format!("{ctx}: invalid texCoord"))
            })?)
            .map_err(|_| ext_err(path, EXT_TEX_TRANSFORM, format!("{ctx}: texCoord overflow")))?,
        };
    let Some(ext) = info
        .get("extensions")
        .and_then(|e| e.get(EXT_TEX_TRANSFORM))
    else {
        return Ok((base_tc, None));
    };
    let offset = match ext.get("offset") {
        None => [0.0, 0.0],
        Some(v) => parse_vec2(v, path, ctx, "offset")?,
    };
    let scale = match ext.get("scale") {
        None => [1.0, 1.0],
        Some(v) => parse_vec2(v, path, ctx, "scale")?,
    };
    let rotation = match ext.get("rotation") {
        None => 0.0,
        Some(v) => v
            .as_f64()
            .filter(|n| n.is_finite())
            .ok_or_else(|| ext_err(path, EXT_TEX_TRANSFORM, format!("{ctx}: invalid rotation")))?,
    };
    let tex_coord_override = match ext.get("texCoord") {
        None => None,
        Some(v) => Some(
            u32::try_from(v.as_u64().ok_or_else(|| {
                ext_err(
                    path,
                    EXT_TEX_TRANSFORM,
                    format!("{ctx}: invalid transform texCoord"),
                )
            })?)
            .map_err(|_| {
                ext_err(
                    path,
                    EXT_TEX_TRANSFORM,
                    format!("{ctx}: transform texCoord overflow"),
                )
            })?,
        ),
    };
    Ok((
        base_tc,
        Some(TextureTransform {
            offset,
            scale,
            rotation,
            tex_coord_override,
        }),
    ))
}

struct MaterialPlan {
    /// Target UV channel (0 or 1) mapped to `(source_tex_coord, affine_transform)`.
    channels: Vec<(u32, TextureTransform)>,
    /// For each present slot, its index into `channels`.
    slot_channel: Vec<(SlotPath, usize)>,
}

fn plan_material(
    mat: &Value,
    mat_idx: usize,
    path: &str,
) -> Result<(Option<MaterialPlan>, bool), GlbNormalizeError> {
    let ctx = match mat.get("name").and_then(Value::as_str) {
        Some(name) if !name.is_empty() => format!("materials[{mat_idx}] ('{name}')"),
        _ => format!("materials[{mat_idx}]"),
    };
    let mut slots: Vec<(SlotPath, u32, Option<TextureTransform>)> = Vec::new();
    let mut base_info: Option<(u32, Option<TextureTransform>)> = None;
    let mut any_tx = false;

    for &slot in SLOTS {
        if let Some(info) = slot_info(mat, slot) {
            let (tc, tx) = parse_transform(info, path, &ctx)?;
            if tx.is_some() {
                any_tx = true;
            }
            if matches!(slot, SlotPath::BaseColor) {
                base_info = Some((tc, tx));
            }
            slots.push((slot, tc, tx));
        }
    }
    if !any_tx {
        return Ok((None, false));
    }

    // Preserve natively only when baseColorTexture carries the shared affine transform,
    // every present slot is equivalent under that matrix, and no slot overrides texCoord
    // or references a channel beyond Bevy's Uv0/Uv1 (bevy_gltf ignores transform.texCoord
    // and pbr_fragment.wesl applies uv_transform to both Uv0 and Uv1).
    if let Some((_, Some(base_tx))) = base_info {
        let all_equiv = slots.iter().all(|(_, tc, tx_opt)| {
            let eff_tx = tx_opt.unwrap_or_default();
            *tc < 2
                && eff_tx.same_affine(&base_tx)
                && eff_tx.tex_coord_override.is_none_or(|o| o == *tc)
        });
        if all_equiv {
            return Ok((None, true));
        }
    }

    let mut channels: Vec<(u32, TextureTransform)> = Vec::new();
    let mut slot_channel = Vec::with_capacity(slots.len());
    for (slot, tc, tx_opt) in slots {
        let tx = tx_opt.unwrap_or_default();
        let src_tc = tx.tex_coord_override.unwrap_or(tc);
        let ch = if let Some(pos) = channels
            .iter()
            .position(|(c, t)| *c == src_tc && t.same_affine(&tx))
        {
            pos
        } else {
            if channels.len() >= 2 {
                return Err(ext_err(
                    path,
                    EXT_TEX_TRANSFORM,
                    format!(
                        "{ctx}: requires more than 2 distinct UV transform channels (Bevy supports Uv0/Uv1 only)"
                    ),
                ));
            }
            let pos = channels.len();
            channels.push((src_tc, tx));
            pos
        };
        slot_channel.push((slot, ch));
    }

    // Keep original untransformed TEXCOORD_0 at output slot 0 whenever present;
    // otherwise prefer keeping source tc=0 at output slot 0.
    let is_raw_uv0 = |(tc, tx): &(u32, TextureTransform)| *tc == 0 && tx.is_identity_affine();
    if channels.len() == 2
        && !is_raw_uv0(&channels[0])
        && (is_raw_uv0(&channels[1]) || (channels[0].0 != 0 && channels[1].0 == 0))
    {
        channels.swap(0, 1);
        for (_, ch) in &mut slot_channel {
            *ch = 1 - *ch;
        }
    }

    Ok((
        Some(MaterialPlan {
            channels,
            slot_channel,
        }),
        false,
    ))
}

/// Returns true if any material requires UV transform baking (cannot be preserved natively).
pub(crate) fn needs_uv_bake(doc: &Value, path: &str) -> Result<bool, GlbNormalizeError> {
    let Some(mats) = doc.get("materials").and_then(Value::as_array) else {
        return Ok(false);
    };
    for (i, mat) in mats.iter().enumerate() {
        let (plan, _) = plan_material(mat, i, path)?;
        if plan.is_some() {
            return Ok(true);
        }
    }
    Ok(false)
}

fn bake_uv_accessor(
    doc: &mut Value,
    bin: &mut Vec<u8>,
    src_acc: usize,
    tx: TextureTransform,
    path: &str,
    limits: &GlbDecodeLimits,
    peak: &mut PeakTracker,
) -> Result<usize, GlbNormalizeError> {
    let ctx = format!("UV accessor[{src_acc}]");
    let layout = accessor_layout(doc, bin, src_acc, path, EXT_TEX_TRANSFORM, &ctx)?;
    if layout.components != 2 {
        return Err(ext_err(
            path,
            EXT_TEX_TRANSFORM,
            format!("{ctx}: expected VEC2, got {} components", layout.components),
        ));
    }
    let comp_size = layout.elem_size / 2;
    let total_vals = layout
        .count
        .checked_mul(2)
        .ok_or_else(|| limit_err(path, EXT_TEX_TRANSFORM, format!("{ctx}: count overflow")))?;
    let vec_bytes = total_vals.checked_mul(4).ok_or_else(|| {
        limit_err(
            path,
            EXT_TEX_TRANSFORM,
            format!("{ctx}: byte size overflow"),
        )
    })?;
    if vec_bytes > limits.max_view_bytes {
        return Err(limit_err(
            path,
            EXT_TEX_TRANSFORM,
            format!(
                "{ctx}: baked UV size {vec_bytes} exceeds limit {}",
                limits.max_view_bytes
            ),
        ));
    }
    let mut values = Vec::with_capacity(total_vals);
    peak.add(vec_bytes);
    for i in 0..layout.count {
        let base = layout.offset + i * layout.stride;
        let u = read_component_f64(
            &bin[base..base + comp_size],
            layout.component_type,
            layout.normalized,
            path,
            EXT_TEX_TRANSFORM,
        )?;
        let v = read_component_f64(
            &bin[base + comp_size..base + 2 * comp_size],
            layout.component_type,
            layout.normalized,
            path,
            EXT_TEX_TRANSFORM,
        )?;
        let [tu, tv] = tx.apply(u, v);
        values.push(tu);
        values.push(tv);
    }
    let new_idx = push_f32_accessor(
        doc,
        bin,
        &values,
        2,
        "VEC2",
        layout.count,
        false,
        Some(34962),
        limits,
        peak,
        path,
        EXT_TEX_TRANSFORM,
    )?;
    peak.sub(vec_bytes);
    Ok(new_idx)
}

/// Preserves native `baseColorTexture` UV transforms and bakes unmapped/differing slots into
/// per-slot `TEXCOORD_0` / `TEXCOORD_1` without double application.
///
/// Returns `(baked_unique_uv_accessors, any_remaining_khr_texture_transform)`.
pub(crate) fn normalize_material_uv_transforms(
    doc: &mut Value,
    bin: &mut Vec<u8>,
    path: &str,
    limits: &GlbDecodeLimits,
    peak: &mut PeakTracker,
) -> Result<(usize, bool), GlbNormalizeError> {
    let mat_count = doc
        .get("materials")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let mut plans: HashMap<usize, MaterialPlan> = HashMap::new();
    let mut any_remaining = false;

    for mi in 0..mat_count {
        let (plan, preserved) = plan_material(&doc["materials"][mi], mi, path)?;
        if preserved {
            any_remaining = true;
        }
        if let Some(p) = plan {
            plans.insert(mi, p);
        }
    }
    if plans.is_empty() {
        return Ok((0, any_remaining));
    }

    let mut baked_cache: HashMap<(usize, [u64; 5]), usize> = HashMap::new();
    let mut baked_count = 0usize;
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
            let Some(mat_idx) = doc["meshes"][mi]["primitives"][pi]
                .get("material")
                .and_then(Value::as_u64)
                .map(|i| i as usize)
            else {
                continue;
            };
            let Some(plan) = plans.get(&mat_idx) else {
                continue;
            };
            let mut new_attrs: Vec<(String, usize)> = Vec::with_capacity(plan.channels.len());
            for (out_tc, &(src_tc, tx)) in plan.channels.iter().enumerate() {
                let src_key = format!("TEXCOORD_{src_tc}");
                let src_acc = doc["meshes"][mi]["primitives"][pi]
                    .get("attributes")
                    .and_then(|a| a.get(&src_key))
                    .and_then(Value::as_u64)
                    .map(|i| i as usize)
                    .ok_or_else(|| {
                        ext_err(
                            path,
                            EXT_TEX_TRANSFORM,
                            format!("meshes[{mi}].primitives[{pi}] material[{mat_idx}] missing {src_key}"),
                        )
                    })?;
                let out_acc = if tx.is_identity_affine() {
                    src_acc
                } else {
                    let key = (src_acc, tx.key());
                    if let Some(&hit) = baked_cache.get(&key) {
                        hit
                    } else {
                        let idx = bake_uv_accessor(doc, bin, src_acc, tx, path, limits, peak)?;
                        baked_cache.insert(key, idx);
                        baked_count += 1;
                        idx
                    }
                };
                new_attrs.push((format!("TEXCOORD_{out_tc}"), out_acc));
            }
            for (k, v) in new_attrs {
                doc["meshes"][mi]["primitives"][pi]["attributes"][&k] = Value::from(v);
            }
        }
    }

    for (&mat_idx, plan) in &plans {
        let mat = &mut doc["materials"][mat_idx];
        for &(slot, out_tc) in &plan.slot_channel {
            let Some(info) = slot_info_mut(mat, slot) else {
                continue;
            };
            if let Some(exts) = info.get_mut("extensions").and_then(Value::as_object_mut) {
                exts.remove(EXT_TEX_TRANSFORM);
                if exts.is_empty()
                    && let Some(obj) = info.as_object_mut()
                {
                    obj.remove("extensions");
                }
            }
            if out_tc == 0 {
                if let Some(obj) = info.as_object_mut() {
                    obj.remove("texCoord");
                }
            } else {
                info["texCoord"] = Value::from(out_tc as u64);
            }
        }
    }

    Ok((baked_count, any_remaining))
}
