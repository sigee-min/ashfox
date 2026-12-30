//! `KHR_texture_transform` preservation and exact per-slot UV baking for Bevy 0.20.1.

use super::{
    EXT_TEX_TRANSFORM, ExpandCtx, GlbDecodeLimits, GlbNormalizeError, PeakTracker, accessor_layout,
    ext_err,
};
use serde_json::Value;
use std::collections::{HashMap, hash_map::Entry};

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

type TextureSlot = &'static [&'static str];
const BASE_COLOR: TextureSlot = &["pbrMetallicRoughness", "baseColorTexture"];
const SLOTS: &[TextureSlot] = &[
    BASE_COLOR,
    &["pbrMetallicRoughness", "metallicRoughnessTexture"],
    &["normalTexture"],
    &["occlusionTexture"],
    &["emissiveTexture"],
];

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
    let Some(ext) = info["extensions"].get(EXT_TEX_TRANSFORM) else {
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
    slot_channel: Vec<(TextureSlot, usize)>,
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
    let mut slots = Vec::new();
    for &slot in SLOTS {
        if let Some(info) = slot.iter().try_fold(mat, |value, key| value.get(*key)) {
            let (tc, tx) = parse_transform(info, path, &ctx)?;
            slots.push((slot, tc, tx));
        }
    }
    if slots.iter().all(|(_, _, tx)| tx.is_none()) {
        return Ok((None, false));
    }

    // Preserve natively only when baseColorTexture carries the shared affine transform,
    // every present slot is equivalent under that matrix, and no slot overrides texCoord
    // or references a channel beyond Bevy's Uv0/Uv1 (bevy_gltf ignores transform.texCoord
    // and pbr_fragment.wesl applies uv_transform to both Uv0 and Uv1).
    if let Some(&(BASE_COLOR, _, Some(base_tx))) = slots.first() {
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

fn bake_uv_accessor(
    expand: &mut ExpandCtx<'_>,
    src_acc: usize,
    tx: TextureTransform,
) -> Result<usize, GlbNormalizeError> {
    let ctx = format!("UV accessor[{src_acc}]");
    let layout = accessor_layout(
        expand.doc,
        expand.bin,
        src_acc,
        expand.path,
        EXT_TEX_TRANSFORM,
        &ctx,
    )?;
    if layout.components != 2 {
        return Err(ext_err(
            expand.path,
            EXT_TEX_TRANSFORM,
            format!("{ctx}: expected VEC2, got {} components", layout.components),
        ));
    }
    expand.emit_f32_accessor(&layout, "VEC2", false, &ctx, |[u, v, ..], dst| {
        dst.copy_from_slice(&tx.apply(u, v));
    })
}

#[derive(Default)]
pub(super) struct UvPlan {
    bakes: HashMap<usize, MaterialPlan>,
    preserved: bool,
    next: usize,
}

impl UvPlan {
    // Stop at the first bake for the pass-through decision. Later material errors
    // must follow mesh validation.
    pub(super) fn next_bake(&mut self, doc: &Value, path: &str) -> Result<bool, GlbNormalizeError> {
        let Some(mats) = doc.get("materials").and_then(Value::as_array) else {
            return Ok(false);
        };
        for (i, mat) in mats.iter().enumerate().skip(self.next) {
            self.next = i + 1;
            let (plan, preserved) = plan_material(mat, i, path)?;
            self.preserved |= preserved;
            if let Some(plan) = plan {
                self.bakes.insert(i, plan);
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub(super) fn apply(
        mut self,
        doc: &mut Value,
        bin: &mut Vec<u8>,
        path: &str,
        limits: &GlbDecodeLimits,
        peak: &mut PeakTracker,
    ) -> Result<(usize, bool), GlbNormalizeError> {
        if self.bakes.is_empty() {
            return Ok((0, self.preserved));
        }
        while self.next_bake(doc, path)? {}
        let count = super::mesh::with_meshes(doc, |doc, meshes| {
            let mut expand = ExpandCtx {
                doc,
                bin,
                limits,
                peak,
                path,
                extension: EXT_TEX_TRANSFORM,
            };
            let mut baked_cache = HashMap::new();
            for (mi, pi, prim) in super::mesh::primitives_mut(meshes) {
                let Some(mat_idx) = prim
                    .get("material")
                    .and_then(Value::as_u64)
                    .map(|i| i as usize)
                else {
                    continue;
                };
                let Some(plan) = self.bakes.get(&mat_idx) else {
                    continue;
                };
                let mut new_attrs = Vec::with_capacity(plan.channels.len());
                for (out_tc, &(src_tc, tx)) in plan.channels.iter().enumerate() {
                    let src_key = format!("TEXCOORD_{src_tc}");
                    let Some(src_acc) = prim["attributes"].get(&src_key).and_then(Value::as_u64)
                    else {
                        return Err(ext_err(
                            path,
                            EXT_TEX_TRANSFORM,
                            format!(
                                "meshes[{mi}].primitives[{pi}] material[{mat_idx}] missing {src_key}"
                            ),
                        ));
                    };
                    let src_acc = src_acc as usize;
                    let out_acc = if tx.is_identity_affine() {
                        src_acc
                    } else {
                        match baked_cache.entry((src_acc, tx.key())) {
                            Entry::Occupied(hit) => *hit.get(),
                            Entry::Vacant(slot) => {
                                *slot.insert(bake_uv_accessor(&mut expand, src_acc, tx)?)
                            }
                        }
                    };
                    new_attrs.push((format!("TEXCOORD_{out_tc}"), out_acc));
                }
                for (k, v) in new_attrs {
                    prim["attributes"][&k] = Value::from(v);
                }
            }
            Ok::<_, GlbNormalizeError>(baked_cache.len())
        })?;
        for (mat_idx, plan) in self.bakes {
            let mat = &mut doc["materials"][mat_idx];
            for (slot, out_tc) in plan.slot_channel {
                if let Some(obj) = slot
                    .iter()
                    .try_fold(&mut *mat, |value, key| value.get_mut(*key))
                    .and_then(Value::as_object_mut)
                {
                    super::remove_extension(obj, EXT_TEX_TRANSFORM);
                    if out_tc == 0 {
                        obj.remove("texCoord");
                    } else {
                        obj.insert("texCoord".into(), Value::from(out_tc as u64));
                    }
                }
            }
        }

        Ok((count, self.preserved))
    }
}
