use super::*;
use std::borrow::Cow;
fn index(v: &Value) -> Result<usize> {
    v.as_u64()
        .and_then(|x| x.try_into().ok())
        .ok_or_else(|| "invalid index".into())
}
fn offset(v: &Value) -> Result<usize> {
    v.get("byteOffset").map_or(Ok(0), index)
}
fn array(v: &Value) -> Result<&[Value]> {
    v.as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| "invalid list".into())
}
fn text(v: &Value) -> Result<&str> {
    v.as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing identity".into())
}
fn slice<'a>(bytes: &'a [u8], v: &Value) -> Result<&'a [u8]> {
    if v["buffer"] != 0 {
        return Err("external animation buffer".into());
    }
    bytes
        .get(offset(v)?..)
        .and_then(|s| s.get(..index(&v["byteLength"]).ok()?))
        .ok_or_else(|| "invalid buffer bounds".into())
}
fn view_bytes<'a>(bytes: &'a [u8], v: &Value) -> Result<Cow<'a, [u8]>> {
    let Some(ext) = v["extensions"].get("EXT_meshopt_compression") else {
        return Ok(Cow::Borrowed(slice(bytes, v)?));
    };
    let count = index(&ext["count"])?;
    let stride = index(&ext["byteStride"])?;
    let size = index(&v["byteLength"])?;
    let src = slice(bytes, ext)?;
    if ext["mode"] != "ATTRIBUTES"
        || ext.get("filter").is_some_and(|f| f != "NONE")
        || !(4..=256).contains(&stride)
        || stride % 4 != 0
        || count.checked_mul(stride) != Some(size)
        || size > 64 * 1024 * 1024
        || count == 0
    {
        return Err("invalid compressed channel".into());
    }
    let mut out = vec![0; size];
    meshoptimizer::decode_vertex_buffer(&mut out, count, stride, src, src.len())
        .map_err(|_| "invalid meshopt data")?;
    Ok(Cow::Owned(out))
}
fn accessor(doc: &Value, bytes: &[u8], id: &Value, width: usize) -> Result<Vec<Vec4>> {
    let a = &doc["accessors"][index(id)?];
    let short = a["componentType"] == 5122 && width == 4 && a["normalized"] == true;
    if a["type"] != ["", "SCALAR", "", "VEC3", "VEC4"][width]
        || a.get("sparse").is_some()
        || !short && (a["componentType"] != 5126 || a["normalized"] == true)
    {
        return Err("invalid channel layout".into());
    }
    let n = index(&a["count"])?;
    let view = &doc["bufferViews"][index(&a["bufferView"])?];
    let data = view_bytes(bytes, view)?;
    let size = if short { 2 } else { 4 };
    let stride = view.get("byteStride").map_or(Ok(width * size), index)?;
    let start = offset(a)?;
    let tail = data.get(start..).ok_or("accessor offset")?;
    if n == 0
        || stride < width * size
        || stride > 252
        || stride % size != 0
        || start % size != 0
        || tail.len() < width * size
        || n - 1 > (tail.len() - width * size) / stride
    {
        return Err("invalid channel bounds".into());
    }
    tail.chunks(stride)
        .take(n)
        .map(|row| {
            let mut v = Vec4::ZERO;
            for (i, b) in row.chunks_exact(size).take(width).enumerate() {
                v[i] = if short {
                    (f32::from(i16::from_le_bytes([b[0], b[1]])) / 32767.).max(-1.)
                } else {
                    f32::from_le_bytes([b[0], b[1], b[2], b[3]])
                };
            }
            if !v.is_finite() {
                return Err("nonfinite key".into());
            }
            Ok(v)
        })
        .collect()
}
fn chunk<'a>(bytes: &mut &'a [u8], kind: &[u8]) -> Result<&'a [u8]> {
    let header = bytes.get(..8).ok_or("missing GLB chunk")?;
    let size = u32::from_le_bytes(header[..4].try_into().unwrap()) as usize;
    if &header[4..] != kind || !size.is_multiple_of(4) || size > bytes.len() - 8 {
        return Err("invalid GLB chunk".into());
    }
    let (data, rest) = bytes[8..].split_at(size);
    *bytes = rest;
    Ok(data)
}
fn container(bytes: &[u8]) -> Result<(Value, &[u8])> {
    if bytes.get(..8) != Some(b"glTF\x02\0\0\0")
        || bytes.get(8..12) != Some(&(bytes.len() as u32).to_le_bytes())
    {
        return Err("invalid GLB".into());
    }
    let mut chunks = &bytes[12..];
    let doc: Value =
        serde_json::from_slice(chunk(&mut chunks, b"JSON")?).map_err(|e| e.to_string())?;
    let bin = if chunks.is_empty() {
        &[][..]
    } else {
        chunk(&mut chunks, b"BIN\0")?
    };
    if !chunks.is_empty() {
        return Err("unexpected GLB chunk".into());
    }
    Ok((doc, bin))
}
pub fn read_rig(bytes: &[u8], zones: Vec<GameHitZone>) -> Result<Rig> {
    let (doc, bin) = container(bytes)?;
    read_document(&doc, bin, zones)
}
/// Decode the mesh-free subset. Charge each referenced channel before expanding reused accessors.
pub fn read_motion(bytes: &[u8]) -> Result<Rig> {
    if bytes.len() > 512 * 1024 {
        return Err("motion file budget".into());
    }
    let (doc, bin) = container(bytes)?;
    if [
        "meshes",
        "skins",
        "materials",
        "images",
        "textures",
        "extensionsUsed",
    ]
    .iter()
    .any(|k| doc.get(k).is_some())
        || array(&doc["bufferViews"])?
            .iter()
            .any(|v| v.get("extensions").is_some())
    {
        return Err("expected uncompressed motion GLB".into());
    }
    let mut budget = 2 * 1024 * 1024usize;
    for a in array(&doc["animations"])? {
        for channel in array(&a["channels"])? {
            let sampler = &a["samplers"][index(&channel["sampler"])?];
            for (key, stride) in [("input", 4), ("output", 16)] {
                let count = index(&doc["accessors"][index(&sampler[key])?]["count"])?;
                budget = budget
                    .checked_sub(count.saturating_mul(stride))
                    .ok_or("motion sample budget")?;
            }
        }
    }
    let set = decode(&doc, bin, vec![], true)?;
    if set.clips.is_empty()
        || set
            .clips
            .iter()
            .any(|c| c.actions.is_empty() || c.tracks.is_empty() && c.paint.is_empty())
    {
        return Err("invalid motion clips".into());
    }
    Ok(set)
}
pub fn read_document(doc: &Value, bin: &[u8], zones: Vec<GameHitZone>) -> Result<Rig> {
    decode(doc, bin, zones, false)
}
fn decode(doc: &Value, bin: &[u8], zones: Vec<GameHitZone>, motion: bool) -> Result<Rig> {
    let bin = if let Some(buffer) = doc["buffers"].get(0) {
        if buffer.get("uri").is_some() {
            return Err("external animation buffer".into());
        }
        bin.get(..index(&buffer["byteLength"])?)
            .ok_or("truncated GLB buffer")?
    } else {
        bin
    };
    let mut rig = Rig::default();
    let nodes = array(&doc["nodes"])?;
    let (parents, order) = hierarchy(nodes)?;
    let joint = bind_joints(nodes, &parents, order, &mut rig)?;
    rig.bind_controls()?;
    validate_grips(&rig, nodes)?;
    if let Some(s) = doc["skins"][0].get("joints") {
        for v in array(s)? {
            rig.skin.push(
                joint
                    .get(index(v)?)
                    .copied()
                    .flatten()
                    .ok_or("unbound skin joint")?,
            )
        }
    }
    let channels = Channels {
        doc,
        bin,
        paint: bind_patches(nodes, &parents, &joint, motion, &mut rig)?,
        joint: &joint,
    };
    channels.bind(&mut rig)?;
    rig.validate_zones(&zones)?;
    rig.zones = zones;
    Ok(rig)
}

type ParentOrder = (Vec<Option<usize>>, Vec<usize>);
fn hierarchy(nodes: &[Value]) -> Result<ParentOrder> {
    let mut parents = vec![None; nodes.len()];
    for (i, n) in nodes.iter().enumerate() {
        if let Some(children) = n.get("children") {
            for child in array(children)? {
                if parents
                    .get_mut(index(child)?)
                    .ok_or("unknown child")?
                    .replace(i)
                    .is_some()
                {
                    return Err("multiple parents".into());
                }
            }
        }
    }
    let mut order: Vec<_> = parents
        .iter()
        .enumerate()
        .filter_map(|(i, p)| p.is_none().then_some(i))
        .collect();
    let mut keep = vec![false; nodes.len()];
    for i in 0..nodes.len() {
        let Some(&at) = order.get(i) else {
            return Err("node cycle".into());
        };
        let n = &nodes[at];
        let d = &n["extras"]["ashfox"];
        keep[at] = d.get("id").is_some() || d["hook"]["kind"] == "anchor";
        if let Some(children) = n.get("children") {
            for child in array(children)? {
                order.push(index(child)?)
            }
        }
    }
    for &i in order.iter().rev() {
        if keep[i]
            && let Some(p) = parents[i]
        {
            keep[p] = true
        }
    }
    order.retain(|&i| keep[i]);
    Ok((parents, order))
}
fn bind_joints(
    nodes: &[Value],
    parents: &[Option<usize>],
    order: Vec<usize>,
    rig: &mut Rig,
) -> Result<Vec<Option<usize>>> {
    let mut joint = vec![None; nodes.len()];
    for i in order {
        let n = &nodes[i];
        let data = n["extras"]["ashfox"].clone();
        let id = data.get("id").map(text).transpose()?.map(str::to_owned);
        let socket = if data["hook"]["kind"] == "anchor" {
            Some(text(&data["hook"]["id"])?.to_owned())
        } else {
            None
        };
        let k = rig.joints.len();
        if let Some(id) = &id
            && rig.bindings.insert(id.clone(), k).is_some()
        {
            return Err(format!("duplicate bone {id}"));
        }
        if let Some(s) = &socket
            && rig.sockets.insert(s.clone(), k).is_some()
        {
            return Err(format!("ambiguous anchor \"{s}\""));
        }
        let mut rest: Local = serde_json::from_value(n.clone()).map_err(|e| e.to_string())?;
        if !rest.valid() || n.get("matrix").is_some() {
            return Err("invalid joint rest frame".into());
        }
        rest.rotation = rest.rotation.normalize();
        let parent = parents[i].and_then(|p| joint[p]);
        if let Some(p) = data["parentId"].as_str()
            && parent.and_then(|k: usize| rig.joints[k].id.as_deref()) != Some(p)
        {
            return Err("inconsistent joint parent".into());
        }
        let limits = data
            .get("limits")
            .map(|v| serde_json::from_value(v.clone()))
            .transpose()
            .map_err(|e| e.to_string())?
            .unwrap_or_default();
        rig.joints.push(Joint {
            node: i,
            id,
            parent,
            data,
            socket,
            rest,
            limits,
        });
        joint[i] = Some(k);
    }
    Ok(joint)
}
fn validate_grips(rig: &Rig, nodes: &[Value]) -> Result<()> {
    let mut support = None;
    let mut used = HashSet::new();
    for (id, &j) in &rig.sockets {
        let props = &rig.joints[j].data["hook"]["props"];
        if props["role"] == "support" && support.replace(id).is_some() {
            return Err("Multiple support anchors".into());
        }
        if let Some(assist) = props["assist"].as_str() {
            let free = *rig.sockets.get(assist).ok_or("Missing assisting grip")?;
            let p = &rig.joints[free].data["hook"]["props"];
            let bone = |key: &str| {
                rig.bindings
                    .get(p[key].as_str().unwrap_or_default())
                    .copied()
                    .ok_or("invalid arm")
            };
            let (u, l, h) = (bone("root")?, bone("bend")?, bone("end")?);
            if id == assist
                || !used.insert(u)
                || p["role"] != "grip"
                || rig.joints[l].parent != Some(u)
                || rig.joints[h].parent != Some(l)
                || !std::iter::successors(rig.joints[free].parent, |&j| rig.joints[j].parent)
                    .any(|j| j == h)
            {
                return Err("Invalid or ambiguous assisting grip".into());
            }
        }
    }
    if support.is_none()
        && nodes
            .iter()
            .any(|n| n["extras"]["ashfox"]["weapon"]["hands"] == 2)
    {
        return Err("Missing required support anchor".into());
    }
    Ok(())
}
// A locator's ashfoxId is its qualified slot and variant. Only the model
// assigns selector bits, including the zero choice for the original face.
fn bind_patches(
    nodes: &[Value],
    parents: &[Option<usize>],
    joints: &[Option<usize>],
    motion: bool,
    rig: &mut Rig,
) -> Result<HashMap<usize, (usize, PaintTarget)>> {
    let mut paint = HashMap::new();
    let mut ids = HashSet::new();
    let mut masks = HashMap::new();
    let mut used = 0;
    let mut choices = HashSet::new();
    for (i, node) in nodes.iter().enumerate() {
        let extras = &node["extras"];
        let patch = extras.get("ashfoxPatch");
        if patch.is_none() && (!motion || extras.get("ashfoxId").is_none()) {
            continue;
        }
        let Some(j) = parents[i].and_then(|p| joints[p]) else {
            continue;
        };
        let joint = &rig.joints[j];
        if joints[i].is_some() || joint.id.is_none() {
            return Err("invalid expression owner".into());
        }
        let target = if motion {
            let id = text(&extras["ashfoxId"])?;
            if patch.is_some() || !joint.data["motionChannels"].is_array() || !ids.insert(id) {
                return Err("invalid motion expression".into());
            }
            PaintTarget::Required(id.to_owned())
        } else {
            let choice: PaintChoice =
                serde_json::from_value(patch.unwrap().clone()).map_err(|e| e.to_string())?;
            let PaintChoice { mask, value } = choice;
            if value & !mask != 0 {
                return Err("invalid expression choice".into());
            }
            if joint.data["motionChannels"].is_array() {
                let id = text(&extras["ashfoxId"])?;
                let (slot, _) = id.rsplit_once('/').ok_or("missing expression slot")?;
                if !choices.insert((slot, value)) {
                    return Err("ambiguous expression choice".into());
                }
                if let Some(prev) = masks.insert(slot, (j, mask)) {
                    if prev != (j, mask) {
                        return Err("inconsistent expression slot".into());
                    }
                } else if used & mask != 0 {
                    return Err("overlapping expression slots".into());
                }
                used |= mask;
                if rig.patches.insert(id.to_owned(), (j, choice)).is_some() {
                    return Err("ambiguous expression target".into());
                }
            }
            PaintTarget::Bound(choice)
        };
        paint.insert(i, (j, target));
    }
    Ok(paint)
}
struct Channels<'a> {
    doc: &'a Value,
    bin: &'a [u8],
    paint: HashMap<usize, (usize, PaintTarget)>,
    joint: &'a [Option<usize>],
}
impl Channels<'_> {
    fn bind(&self, rig: &mut Rig) -> Result<()> {
        let doc = self.doc;
        let mut names = HashSet::new();
        let mut actions = HashSet::new();
        if let Some(animations) = doc.get("animations") {
            for a in array(animations)? {
                let name = text(&a["name"])?.to_owned();
                let extras = &a["extras"];
                let duration = extras["ashfoxDurationSeconds"]
                    .as_f64()
                    .filter(|&v| v >= 0. && v <= f32::MAX as f64)
                    .ok_or("invalid duration")?;
                let looping = match text(&extras["ashfoxLoop"])? {
                    "loop" => true,
                    "once" | "hold_on_last_frame" => false,
                    _ => return Err("invalid loop".into()),
                };
                if let Some(cues) = extras.get("ashfoxCues") {
                    for cue in array(cues)? {
                        if let Some(anchor) = cue.get("anchor") {
                            let id = text(anchor)?;
                            if rig.bindings.contains_key(id) == rig.sockets.contains_key(id) {
                                return Err(format!("unbound or ambiguous cue {id}"));
                            }
                        }
                    }
                }
                let mut clip = Clip {
                    name,
                    extras: extras.clone(),
                    duration,
                    looping,
                    actions: vec![],
                    tracks: Default::default(),
                    paint: vec![],
                };
                if !names.insert(clip.name.clone()) {
                    return Err("duplicate clip".into());
                }
                for key in array(&extras["ashfoxActions"])? {
                    let key = text(key)?;
                    if !actions.insert(key) {
                        return Err("duplicate action".into());
                    }
                    clip.actions.push(key.to_owned());
                }
                self.tracks(a, rig, &mut clip)?;
                rig.clips.push(clip);
            }
        }
        for clip in &rig.clips {
            if clip
                .actions
                .iter()
                .any(|id| id != &clip.name && names.contains(id))
            {
                return Err("ambiguous action name".into());
            }
        }
        Ok(())
    }
    fn tracks(&self, a: &Value, rig: &Rig, clip: &mut Clip) -> Result<()> {
        let Self {
            doc,
            bin,
            ref paint,
            joint,
        } = *self;
        let mut seen = HashSet::new();
        let mut tracks = vec![];
        for channel in array(&a["channels"])? {
            let target = &channel["target"];
            let i = index(&target["node"])?;
            let path: Path =
                serde_json::from_value(target["path"].clone()).map_err(|e| e.to_string())?;
            if !seen.insert((i, path)) {
                return Err("duplicate channel".into());
            }
            let sampler = &a["samplers"][index(&channel["sampler"])?];
            let step = match sampler
                .get("interpolation")
                .map(text)
                .transpose()?
                .unwrap_or("LINEAR")
            {
                "STEP" => true,
                "LINEAR" => false,
                _ => return Err("unsupported interpolation".into()),
            };
            let times: Vec<_> = accessor(doc, bin, &sampler["input"], 1)?
                .into_iter()
                .map(|v| v.x)
                .collect();
            let mut values = accessor(
                doc,
                bin,
                &sampler["output"],
                if path == Path::Rotation { 4 } else { 3 },
            )?;
            if times.len() != values.len()
                || times[0] < 0.
                || times.windows(2).any(|w| w[1] <= w[0])
            {
                return Err("invalid sample times".into());
            }
            if let Some((p, target)) = paint.get(&i) {
                if path != Path::Scale
                    || !step
                    || values.iter().any(|v| {
                        let scale = v.truncate();
                        scale != Vec3::ZERO && scale != Vec3::ONE
                    })
                {
                    return Err("invalid expression channel".into());
                }
                clip.paint.push((
                    *p,
                    target.clone(),
                    times
                        .into_iter()
                        .zip(values)
                        .map(|(t, v)| (t, v.x == 1.))
                        .collect(),
                ));
                continue;
            }
            let j = joint
                .get(i)
                .copied()
                .flatten()
                .ok_or("unbound animation channel")?;
            if rig.joints[j].id.is_none() {
                return Err("non-bone target".into());
            }
            if path == Path::Rotation {
                for q in &mut values {
                    if (q.length_squared() - 1.).abs() > 0.001 {
                        return Err("invalid quaternion".into());
                    }
                    *q = q.normalize()
                }
            }
            tracks.push(Track {
                joint: j,
                path,
                times: times.into(),
                values: values.into(),
                step,
            });
        }
        clip.tracks = tracks.into();
        Ok(())
    }
}
